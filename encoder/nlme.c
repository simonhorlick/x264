/*****************************************************************************
 * nlme.c: non-local motion estimation
 *****************************************************************************
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation; either version 2 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software
 * Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02111, USA.
 *****************************************************************************/

/* The normal analysis codes each macroblock in whatever way is cheapest for that macroblock.
 * But the motion it ends up with is also handed on:
 *
 *  - The right, bottom-left and bottom neighbours (its "dependents") predict their vectors from
 *    it, and inherit it outright as P_SKIP, B_SKIP or spatial direct.
 *  - Where the prediction error is below what the quantiser resolves, no residual is coded and
 *    the reconstruction is a copy along the vector.  The error of that copy is then inherited by
 *    every block, in this frame and in later ones, that predicts from it.
 *  - What is inherited along the top row spreads down the whole frame.  It starts out as zero
 *    motion, and a macroblock that is static in the next reference forces zero motion on the
 *    B-frames in between (col_zero_flag), so in a pan most of a B-frame can end up static with
 *    each macroblock judging that good enough for itself.
 *
 * --nlme takes this into account in two ways.
 *
 * P-frames price motion with a lambda below the quantiser's (nlme_lower_lambda), so that a more
 * accurate vector isn't rejected for a few bits that the frames predicting from it would repay.
 * Where no residual is expected (the "copy regime") motion is all there is to code, and without
 * psy-RD the whole RD decision uses that lambda.
 *
 * With RD mode decision, the choice between the ways to code a macroblock is made by
 * nlme_arbitrate, which adds to the RD cost of each option
 *  - what the dependents then pay: the cheaper of inheriting what they are handed and coding a
 *    vector of their own, both estimated from the distortion of the prediction;
 *  - a charge for working against the frame's pan, which is the lookahead's most common vector:
 *    for static blocks in P-frames, and for leaving the pan in the top row of a B-frame's slice
 *    (nlme_pan_bits).
 * In P-frames this is done in the copy regime, and the options are the analysis' own result,
 * P_SKIP, the vectors found in the neighbourhood and the pan.  In B-frames with spatial direct
 * they are the analysis' own result, the 16x16 types and, in the top row where direct prediction
 * doesn't follow it, the pan.  Skip shortcuts in the analysis would bypass the decision, so they
 * are not taken where it matters.
 *
 * Separately, the RD cost of B_SKIP gets a correction it needs for a fair comparison
 * (nlme_bskip_flag_credit).
 *
 * Arbitration needs subme >= 6 (7 for B-frames), progressive frames and no sliced threads.  The
 * lookahead is made to search every frame up to its border, as its vectors are used throughout.
 * Lossless encoding turns nlme off: distortion has no price there. */

/* P-frame motion is priced with the lambda of (qp - NLME_QP_OFFSET).  MB-tree has already lowered
 * qp where it expects propagation, so give back this much of what it did.  In CQP the cost tables
 * start at the lowest of the frame types' qps, which limits the offset (to 3 by default). */
#define NLME_QP_OFFSET 5
#define NLME_TREE_SCALE 0.5f
/* Copy regime: 16x16 satd below this many lambdas (the same bound early P_SKIP uses). */
#define NLME_COPY_THRESH 300
/* Bits a dependent is assumed to need for coding a vector of its own. */
#define NLME_CODED_BITS 12
/* A dependent codes residual if its prediction is worse than what the quantiser would leave, so
 * distortion worth more bits than this isn't kept. */
#define NLME_SSD_CAP_BITS 128
/* A pan is a motion of at least a pixel per frame shared by this percentage of the frame. */
#define NLME_PAN_SHARE 40
/* Top row of a B-frame: tolerance around the pan in qpel, and the charge for leaving it. */
#define NLME_PAN_TOLERANCE 3
#define NLME_PAN_BITS 64

#define NLME_MAX_OPTIONS 10

/* Refs and vectors by list and 8x8 block, like h->mb.cache.direct_ref/direct_mv. */
typedef struct
{
    int8_t ref[2][4];
    ALIGNED_4( int16_t mv[2][4][2] );
} nlme_motion_t;

/* A way to code the current macroblock. */
typedef struct
{
    int i_type;
    int i_partition;
    int i_cost;
    int b_new;      /* not from the analysis, which has neither measured nor refined it */
    nlme_motion_t motion;
} nlme_option_t;

static int nlme_bits_cost( x264_mb_analysis_t *a, int bits )
{
    return ((int64_t)bits * a->i_lambda2 + 128) >> 8;
}

static void nlme_lower_lambda( x264_t *h, x264_mb_analysis_t *a )
{
    float offset = NLME_QP_OFFSET;
    if( h->param.rc.b_mb_tree )
        offset -= NLME_TREE_SCALE * (h->fenc->f_qp_offset_aq[h->mb.i_mb_xy] - h->fenc->f_qp_offset[h->mb.i_mb_xy]);
    int qp = a->i_mv_qp - x264_clip3( (int)floorf( offset + .5f ), 0, NLME_QP_OFFSET );
    a->i_mv_qp = qp = X264_MAX( qp, X264_MIN( h->param.rc.i_qp_min, QP_MAX_SPEC ) );
    a->i_lambda = x264_lambda_tab[qp];
    qp = X264_MIN( qp, QP_MAX_SPEC );
    a->p_cost_mv = h->cost_mv[qp];
    a->p_cost_ref[0] = h->cost_table->ref[qp][x264_clip3(h->sh.i_num_ref_idx_l0_active-1,0,2)];
}

/* RD costs leave out mb_skip_flag, whose context is whether the left and top macroblocks are
 * skipped: inside a run of skips, not skipping costs several bits.  Returns the difference.
 * Psy-RD's strength was tuned with the flag left out, so leave it at that. */
static int nlme_bskip_flag_credit( x264_t *h, x264_mb_analysis_t *a, int i_bskip_cost )
{
    if( !h->param.analyse.b_nlme || !h->param.b_cabac || h->mb.i_psy_rd )
        return 0;
    uint8_t state = h->cabac.state[24 + h->mb.cache.i_neighbour_skip];
    int noskip = ((uint64_t)x264_cabac_entropy[state]   * a->i_lambda2 + 32768) >> 16;
    int skip   = ((uint64_t)x264_cabac_entropy[state^1] * a->i_lambda2 + 32768) >> 16;
    return X264_MIN( noskip - skip, i_bskip_cost );
}

static void nlme_set_motion( nlme_motion_t *m, int list, int ref, int mvx, int mvy )
{
    for( int i8 = 0; i8 < 4; i8++ )
    {
        m->ref[list][i8] = ref;
        m->mv[list][i8][0] = mvx;
        m->mv[list][i8][1] = mvy;
    }
}

static void nlme_lookahead_motion( x264_t *h, int mb_xy, nlme_motion_t *m )
{
    for( int l = 0; l < 2; l++ )
    {
        int16_t (*mvs)[2] = h->mb.nlme_mvs[l];
        if( mvs )
            nlme_set_motion( m, l, 0, mvs[mb_xy][0]*2, mvs[mb_xy][1]*2 );
        else
            nlme_set_motion( m, l, -1, 0, 0 );
    }
}

/* Find the lookahead's vectors towards ref 0 of each list, which are in lowres qpel and NULL if
 * that isn't what it searched, and the frame's pan: the most common of a sample of them. */
void x264_nlme_frame_init( x264_t *h )
{
    for( int l = 0; l < 2; l++ )
    {
        int dist = h->i_ref[l] ? abs( h->fref[l][0]->i_frame - h->fenc->i_frame ) : INT_MAX;
        int16_t (*mvs)[2] = dist <= h->param.i_bframe+1 ? h->fenc->lowres_mvs[l][dist-1] : NULL;
        if( mvs && mvs[0][0] == 0x7fff )
            mvs = NULL;
        h->mb.nlme_mvs[l] = mvs;
        int16_t *pan = h->mb.nlme_pan_mv[l];
        int n = h->mb.i_mb_count, best = 0;
        for( int s = 0; mvs && s < 32; s++ )
        {
            int16_t *mv = mvs[(2*s+1)*n/64];
            int count = 0;
            for( int i = 0; i < n; i++ )
                count += abs( mvs[i][0] - mv[0] ) <= 1 && abs( mvs[i][1] - mv[1] ) <= 1;
            if( count > best )
            {
                best = count;
                pan[0] = mv[0]*2;
                pan[1] = mv[1]*2;
            }
        }
        h->mb.b_nlme_pan[l] = best*100 >= n*NLME_PAN_SHARE && X264_MAX( abs( pan[0] ), abs( pan[1] ) ) >= 4*dist;
    }
}

/* What it costs the rest of the frame, or the B-frames that refer to it, if the current macroblock
 * hands on this motion in a pan. */
static int nlme_pan_bits( x264_t *h, const nlme_motion_t *m )
{
    int bits = 0;
    if( h->sh.i_type == SLICE_TYPE_P )
    {
        /* Static blocks set col_zero_flag for the B-frames in between (assume as many as the
         * settings allow, up to 3), which then have to code the pan. */
        for( int i8 = 0; i8 < 4; i8++ )
            if( h->mb.b_nlme_pan[0] && !m->ref[0][i8] && abs( m->mv[0][i8][0] ) <= 1 && abs( m->mv[0][i8][1] ) <= 1 )
                bits += X264_MIN( h->param.i_bframe, 3 ) * NLME_CODED_BITS / 4;
    }
    else if( !(h->mb.i_neighbour & MB_TOP) )
    {
        /* The right neighbour inherits the top-right block. */
        for( int l = 0; l < 2; l++ )
            if( h->mb.b_nlme_pan[l] &&
                ( m->ref[l][1] || abs( m->mv[l][1][0] - h->mb.nlme_pan_mv[l][0] ) > NLME_PAN_TOLERANCE ||
                                  abs( m->mv[l][1][1] - h->mb.nlme_pan_mv[l][1] ) > NLME_PAN_TOLERANCE ) )
                bits = NLME_PAN_BITS;
    }
    return bits;
}

/* Whether skipping the current macroblock is subject to that charge, so that it mustn't be skipped
 * without going through nlme_arbitrate. */
static int nlme_skip_breaks_pan( x264_t *h, x264_mb_analysis_t *a )
{
    nlme_motion_t m;
    if( !a->b_nlme_rd )
        return 0;
    if( h->sh.i_type == SLICE_TYPE_P )
        nlme_set_motion( &m, 0, 0, h->mb.cache.pskip_mv[0], h->mb.cache.pskip_mv[1] );
    else
    {
        memcpy( m.ref, h->mb.cache.direct_ref, sizeof(m.ref) );
        memcpy( m.mv, h->mb.cache.direct_mv, sizeof(m.mv) );
    }
    return nlme_pan_bits( h, &m ) > 0;
}

/* Whether macroblock (mb_x,mb_y) can use a vector: it has to stay inside the padded reference, and
 * inside what frame threads have reconstructed of it. */
static int nlme_mv_usable( x264_t *h, int mb_x, int mb_y, const int16_t mv[2] )
{
    int x = mv[0] + 4*16*(mb_x - h->mb.i_mb_x);
    int y = mv[1] + 4*16*(mb_y - h->mb.i_mb_y);
    return x >= h->mb.mv_min_spel[0] && x <= h->mb.mv_max_spel[0] &&
           y >= h->mb.mv_min_spel[1] && y <= h->mb.mv_max_spel[1];
}

/* Luma distortion of macroblock (mb_x,mb_y) if it is predicted with this motion, as measured by
 * ssd_plane.  COST_MAX if it can't be.  All blocks use the first one's ref, which is close enough
 * for an estimate. */
static int nlme_pred_ssd( x264_t *h, int mb_x, int mb_y, const nlme_motion_t *m )
{
    ALIGNED_ARRAY_32( pixel, pix,[2],[16*16] );
    int n = 0;
    for( int l = 0; l < 2; l++ )
    {
        if( m->ref[l][0] < 0 )
            continue;
        const x264_weight_t *weight = l ? x264_weight_none : h->sh.weight[m->ref[l][0]];
        x264_frame_t *ref = h->fref[l][m->ref[l][0]];
        intptr_t stride = ref->i_stride[0];
        int b_split = !!memcmp( m->mv[l][0], m->mv[l][1], 3*sizeof(m->mv[l][0]) );
        int size = b_split ? 8 : 16;
        for( int i8 = 0; i8 < (b_split ? 4 : 1); i8++ )
        {
            if( !nlme_mv_usable( h, mb_x, mb_y, m->mv[l][i8] ) )
                return COST_MAX;
            int x = 8*(i8&1), y = 8*(i8>>1);
            intptr_t offset = 16*mb_x + x + (16*mb_y + y)*stride;
            pixel *src[4] = { ref->filtered[0][0]+offset, ref->filtered[0][1]+offset,
                              ref->filtered[0][2]+offset, ref->filtered[0][3]+offset };
            h->mc.mc_luma( &pix[n][x + 16*y], 16, src, stride, m->mv[l][i8][0], m->mv[l][i8][1], size, size, weight );
        }
        n++;
    }
    if( !n )
        return COST_MAX;
    if( n == 2 )
        h->mc.avg[PIXEL_16x16]( pix[0], 16, pix[0], 16, pix[1], 16, h->mb.bipred_weight[m->ref[0][0]][m->ref[1][0]] );

    intptr_t stride = h->fenc->i_stride[0];
    pixel *fenc = h->fenc->plane[0] + 16*mb_x + 16*mb_y*stride;
    int ssd = h->pixf.ssd[PIXEL_16x16]( fenc, stride, pix[0], 16 );
    if( h->mb.i_psy_rd )
    {
        uint64_t pred_acs = h->pixf.hadamard_ac[PIXEL_16x16]( pix[0], 16 );
        uint64_t fenc_acs = h->pixf.hadamard_ac[PIXEL_16x16]( fenc, stride );
        int satd = ( abs( (int32_t)pred_acs - (int32_t)fenc_acs )
                   + abs( (int32_t)(pred_acs>>32) - (int32_t)(fenc_acs>>32) ) ) >> 1;
        int64_t psy = ((int64_t)satd * h->mb.i_psy_rd * h->mb.i_psy_rd_lambda + 128) >> 8;
        ssd += X264_MIN( psy, COST_MAX/4 );
    }
    return ssd;
}

/* Ref and mv of 4x4 block (bx,by) as seen by a dependent, if the current macroblock ends up with
 * motion cur and the ones not coded yet with the lookahead's.  Returns the ref, -1 if the block
 * doesn't use the list, -2 if it isn't available, the last two with a zero mv. */
static int nlme_neighbour( x264_t *h, int bx, int by, int list, const nlme_motion_t *cur, int16_t mv[2] )
{
    M32( mv ) = 0;
    if( bx < 0 || by < 0 || bx >= 4*h->mb.i_mb_width )
        return -2;
    int mb_xy = (bx>>2) + (by>>2)*h->mb.i_mb_stride;
    if( mb_xy < h->mb.i_mb_xy )
    {
        if( h->mb.slice_table[mb_xy] != h->sh.i_first_mb )
            return -2;
        CP32( mv, h->mb.mv[list][bx + by*h->mb.i_b4_stride] );
        return h->mb.ref[list][(bx>>1) + (by>>1)*h->mb.i_b8_stride];
    }
    if( mb_xy > h->mb.i_mb_xy )
    {
        int16_t (*mvs)[2] = h->mb.nlme_mvs[list];
        if( !mvs )
            return -1;
        mv[0] = mvs[mb_xy][0]*2;
        mv[1] = mvs[mb_xy][1]*2;
        return 0;
    }
    int i8 = ((bx>>1)&1) + (by&2);
    CP32( mv, cur->mv[list][i8] );
    return cur->ref[list][i8];
}

/* The motion that dependent (mb_x,mb_y) inherits if the current macroblock ends up with motion cur.
 * Mirrors x264_mb_predict_mv_pskip and mb_predict_mv_direct16x16_spatial. */
static void nlme_inherit( x264_t *h, int mb_x, int mb_y, const nlme_motion_t *cur, nlme_motion_t *m )
{
    int b_bframe = h->sh.i_type == SLICE_TYPE_B;
    int bx = 4*mb_x, by = 4*mb_y;
    nlme_set_motion( m, 1, -1, 0, 0 );
    for( int l = 0; l <= b_bframe; l++ )
    {
        ALIGNED_4( int16_t mv[4][2] );
        int ref_a = nlme_neighbour( h, bx-1, by,   l, cur, mv[0] );
        int ref_b = nlme_neighbour( h, bx,   by-1, l, cur, mv[1] );
        int ref_c = nlme_neighbour( h, bx+4, by-1, l, cur, mv[2] );
        if( ref_c == -2 )
            ref_c = nlme_neighbour( h, bx-1, by-1, l, cur, mv[2] );
        int ref = b_bframe ? X264_MIN3( (unsigned)ref_a, (unsigned)ref_b, (unsigned)ref_c ) : 0;
        if( !b_bframe && ( ref_a == -2 || ref_b == -2 || !(ref_a | M32( mv[0] )) || !(ref_b | M32( mv[1] )) ) )
            M32( mv[3] ) = 0;
        else if( (ref_a == ref) + (ref_b == ref) + (ref_c == ref) == 1 )
            CP32( mv[3], mv[ref_a == ref ? 0 : ref_b == ref ? 1 : 2] );
        else
            x264_median_mv( mv[3], mv[0], mv[1], mv[2] );
        nlme_set_motion( m, l, ref, mv[3][0], mv[3][1] );
    }
    if( !b_bframe )
        return;

    if( m->ref[0][0] < 0 && m->ref[1][0] < 0 )
        memset( m->ref, 0, sizeof(m->ref) );
    /* col_zero_flag */
    x264_frame_t *col = h->fref[1][0];
    if( IS_INTRA( col->mb_type[mb_x + mb_y*h->mb.i_mb_stride] ) )
        return;
    for( int i8 = 0; i8 < 4; i8++ )
    {
        int x = i8&1, y = i8>>1;
        int b8 = 2*mb_x + x + (2*mb_y + y)*h->mb.i_b8_stride;
        int list = col->ref[0][b8] < 0;
        int16_t *mv = col->mv[list][bx + 3*x + (by + 3*y)*h->mb.i_b4_stride];
        if( !col->ref[list][b8] && abs( mv[0] ) <= 1 && abs( mv[1] ) <= 1 )
            for( int l = 0; l < 2; l++ )
                if( !m->ref[l][i8] )
                    M32( m->mv[l][i8] ) = 0;
    }
}

/* Add an option that the analysis has measured. */
static int nlme_add_measured( x264_t *h, x264_mb_analysis_t *a, nlme_option_t *opt, int n, int type, int partition, int cost )
{
    nlme_option_t *o = &opt[n];
    o->i_type = h->mb.i_type = type;
    o->i_partition = h->mb.i_partition = partition;
    o->i_cost = cost;
    o->b_new = 0;
    for( int l = 0; l < 2; l++ )
        nlme_set_motion( &o->motion, l, -1, 0, 0 );
    if( IS_INTRA( type ) )
        return n+1;
    analyse_update_cache( h, a );
    for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
        for( int i8 = 0; i8 < 4; i8++ )
        {
            /* the outer corners, which is what the dependents see */
            o->motion.ref[l][i8] = h->mb.cache.ref[l][x264_scan8[5*i8]];
            CP32( o->motion.mv[l][i8], h->mb.cache.mv[l][x264_scan8[5*i8]] );
        }
    return n+1;
}

/* Add an option with 16x16 motion that is still to be measured, unless its vectors can't be used or
 * another option already has the same motion. */
static int nlme_add_new( x264_t *h, nlme_option_t *opt, int n, int type, const nlme_motion_t *m )
{
    for( int l = 0; l < 2; l++ )
        if( m->ref[l][0] >= 0 && !nlme_mv_usable( h, h->mb.i_mb_x, h->mb.i_mb_y, m->mv[l][0] ) )
            return n;
    /* skipping is worth a try even if the same motion has been coded */
    for( int k = 0; k < n && type != P_SKIP; k++ )
        if( !memcmp( &opt[k].motion, m, sizeof(*m) ) )
            return n;
    opt[n] = (nlme_option_t){ .i_type = type, .i_partition = D_16x16, .b_new = 1, .motion = *m };
    return n+1;
}

static int nlme_rd_cost( x264_t *h, x264_mb_analysis_t *a, nlme_option_t *o )
{
    h->mb.i_type = o->i_type;
    h->mb.i_partition = o->i_partition;
    for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
    {
        x264_macroblock_cache_ref( h, 0, 0, 4, 4, l, o->motion.ref[l][0] );
        x264_macroblock_cache_mv_ptr( h, 0, 0, 4, 4, l, o->motion.mv[l][0] );
        if( o->motion.ref[l][0] < 0 )
            x264_macroblock_cache_mvd( h, 0, 0, 4, 4, l, 0 );
    }
    return rd_cost_mb( h, a->i_lambda2 );
}

/* Whether a macroblock that doesn't precede the current one is in the frame and in its slice. */
static int nlme_mb_exists( x264_t *h, int mb_x, int mb_y )
{
    return mb_x >= 0 && mb_x < h->mb.i_mb_width && mb_x + mb_y*h->mb.i_mb_stride <= h->sh.i_last_mb;
}

/* The dependents, and the macroblock itself. */
static const int8_t nlme_around[4][2] = { {1,0}, {-1,1}, {0,1}, {0,0} };

/* Choose between n ways to code the current macroblock. */
static void nlme_arbitrate( x264_t *h, x264_mb_analysis_t *a, nlme_option_t *opt, int n,
                            int *i_type, int *i_partition, int *i_cost )
{
    int b_bframe = h->sh.i_type == SLICE_TYPE_B;
    nlme_motion_t m;
    /* What each dependent pays for coding a vector of its own, which it can whatever it is handed. */
    int own[3] = {0};
    for( int i = 0; i < 3; i++ )
    {
        int mb_x = h->mb.i_mb_x + nlme_around[i][0];
        int mb_y = h->mb.i_mb_y + nlme_around[i][1];
        if( !nlme_mb_exists( h, mb_x, mb_y ) )
            continue;
        own[i] = nlme_bits_cost( a, NLME_SSD_CAP_BITS );
        if( b_bframe )
        {
            nlme_lookahead_motion( h, mb_x + mb_y*h->mb.i_mb_stride, &m );
            own[i] = X264_MIN( own[i], nlme_pred_ssd( h, mb_x, mb_y, &m ) );
        }
        else
            for( int k = 0; k < n; k++ )
                own[i] = X264_MIN( own[i], nlme_pred_ssd( h, mb_x, mb_y, &opt[k].motion ) );
        own[i] += nlme_bits_cost( a, NLME_CODED_BITS );
    }

    int best = 0;
    int64_t best_total = INT64_MAX;
    for( int k = 0; k < n; k++ )
    {
        nlme_option_t *o = &opt[k];
        if( o->b_new )
            o->i_cost = nlme_rd_cost( h, a, o );
        int64_t total = (int64_t)o->i_cost + nlme_bits_cost( a, nlme_pan_bits( h, &o->motion ) );
        int64_t future = 0;
        for( int i = 0; i < 3 && total < best_total; i++ )
            if( own[i] )
            {
                int mb_x = h->mb.i_mb_x + nlme_around[i][0];
                int mb_y = h->mb.i_mb_y + nlme_around[i][1];
                nlme_inherit( h, mb_x, mb_y, &o->motion, &m );
                future += X264_MIN( own[i], nlme_pred_ssd( h, mb_x, mb_y, &m ) );
            }
        /* P-frame dependents are likely to find something better than either. */
        total += b_bframe ? future : (future+1)>>1;
        if( total < best_total )
        {
            best_total = total;
            best = k;
        }
    }

    nlme_option_t *o = &opt[best];
    *i_type = h->mb.i_type = o->i_type;
    *i_partition = h->mb.i_partition = o->i_partition;
    *i_cost = o->i_cost;
    if( o->b_new )
    {
        a->b_nlme_final = 1;
        for( int l = 0; l < 2; l++ )
            if( !o->motion.ref[l][0] )
            {
                x264_mb_analysis_list_t *list = l ? &a->l1 : &a->l0;
                x264_me_t *me = o->i_type == B_BI_BI ? &list->bi16x16 : &list->me16x16;
                me->i_ref = 0;
                CP32( me->mv, o->motion.mv[l][0] );
                CP32( h->mb.mvr[l][0][h->mb.i_mb_xy], o->motion.mv[l][0] );
            }
    }
}

static void nlme_decide_p( x264_t *h, x264_mb_analysis_t *a, int *i_type, int *i_partition, int *i_cost )
{
    static const int8_t neighbours[3] = { -1, -8, -8+4 };
    nlme_option_t opt[NLME_MAX_OPTIONS];
    nlme_motion_t m;
    int n = nlme_add_measured( h, a, opt, 0, *i_type, *i_partition, *i_cost );
    nlme_set_motion( &m, 1, -1, 0, 0 );
    nlme_set_motion( &m, 0, 0, h->mb.cache.pskip_mv[0], h->mb.cache.pskip_mv[1] );
    n = nlme_add_new( h, opt, n, P_SKIP, &m );
    for( int i = 0; i < 3; i++ )
    {
        int i8 = X264_SCAN8_0 + neighbours[i];
        if( h->mb.cache.ref[0][i8] )
            continue;
        nlme_set_motion( &m, 0, 0, h->mb.cache.mv[0][i8][0], h->mb.cache.mv[0][i8][1] );
        n = nlme_add_new( h, opt, n, P_L0, &m );
    }
    if( h->mb.b_nlme_pan[0] )
    {
        nlme_set_motion( &m, 0, 0, h->mb.nlme_pan_mv[0][0], h->mb.nlme_pan_mv[0][1] );
        n = nlme_add_new( h, opt, n, P_L0, &m );
    }
    for( int i = 0; i < 4; i++ )
    {
        int mb_x = h->mb.i_mb_x + nlme_around[i][0];
        int mb_y = h->mb.i_mb_y + nlme_around[i][1];
        if( !nlme_mb_exists( h, mb_x, mb_y ) )
            continue;
        nlme_lookahead_motion( h, mb_x + mb_y*h->mb.i_mb_stride, &m );
        if( !m.ref[0][0] )
            n = nlme_add_new( h, opt, n, P_L0, &m );
    }
    nlme_arbitrate( h, a, opt, n, i_type, i_partition, i_cost );
}

static void nlme_decide_b( x264_t *h, x264_mb_analysis_t *a, int *i_type, int *i_partition, int *i_cost, int i_bskip_cost )
{
    if( !a->b_direct_available )
        return;
    nlme_option_t opt[NLME_MAX_OPTIONS];
    /* skip and direct hand on the same motion, so only the cheaper one is of interest */
    int b_direct = a->i_rd16x16direct < i_bskip_cost;
    int types[4] = { b_direct ? B_DIRECT : B_SKIP, B_L0_L0, B_L1_L1, B_BI_BI };
    int costs[4] = { X264_MIN( a->i_rd16x16direct, i_bskip_cost ), a->l0.i_rd16x16, a->l1.i_rd16x16, a->i_rd16x16bi };
    int n = nlme_add_measured( h, a, opt, 0, *i_type, *i_partition, *i_cost );
    for( int i = 0; i < 4; i++ )
        if( costs[i] < COST_MAX && ( opt[0].i_type != types[i] || opt[0].i_partition != D_16x16 ) )
            n = nlme_add_measured( h, a, opt, n, types[i], D_16x16, costs[i] );
    if( nlme_skip_breaks_pan( h, a ) )
    {
        nlme_motion_t m;
        int *b_pan = h->mb.b_nlme_pan;
        for( int l = 0; l < 2; l++ )
            nlme_set_motion( &m, l, b_pan[l] ? 0 : -1, b_pan[l] ? h->mb.nlme_pan_mv[l][0] : 0, b_pan[l] ? h->mb.nlme_pan_mv[l][1] : 0 );
        n = nlme_add_new( h, opt, n, b_pan[0] && b_pan[1] ? B_BI_BI : b_pan[0] ? B_L0_L0 : B_L1_L1, &m );
    }
    nlme_arbitrate( h, a, opt, n, i_type, i_partition, i_cost );
}
