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

/* The normal analysis decides each macroblock's motion greedily: the vector that is cheapest
 * for this block, given what was already coded.  But a P-frame macroblock's vector does not
 * only affect that block:
 *
 *  - Its right, bottom-left and bottom neighbours predict their own vectors from it, and
 *    inherit it outright if they are coded as P_SKIP.
 *  - Where the prediction error is below what the quantiser can resolve, no residual is
 *    coded and the reconstruction is a plain copy along the vector.  Whatever error that
 *    copy has is then handed on unchanged to every block, in this and in later frames,
 *    that predicts from it.
 *
 * --nlme accounts for both, in P-frames only:
 *
 *  1. The motion search prices vectors with a lambda below the one implied by the
 *     quantiser (mb_analyse_init_qp), so that a slightly more accurate vector is not
 *     rejected for a few bits that the frames predicting from it would repay.
 *  2. For macroblocks in the "copy regime" described above, the RD lambda is lowered the
 *     same way, and the final decision is arbitrated between the greedy result, P_SKIP,
 *     and coding one of the vectors found in the neighbourhood (including the lookahead's
 *     motion for this block and for its dependents).  Each option is scored by its real RD
 *     cost plus an estimate of what the dependents then pay (nlme_future_cost).
 *     Early P_SKIP detection is the greedy shortcut around exactly this decision, so it is
 *     not used: skip is chosen by the arbitration instead.
 *
 *  3. In B-frames a skipped macroblock hands its direct vectors on in the same way, so
 *     coding a macroblock in the middle of a run of skips costs its neighbours as well.
 *     B_SKIP gets a small credit when the left and top macroblocks are both skipped
 *     (nlme_bskip_run_credit).
 *
 * Parts 2 and 3 need RD mode decision (subme >= 6) and are skipped with psy-RD, whose RD
 * cost deliberately departs from the distortion this reasoning is about. */

/* Lambda used for P-frame motion decisions is the one of (qp - NLME_QP_OFFSET).  MB-tree has
 * already lowered qp where it expects propagation, so give back half of that. */
#define NLME_QP_OFFSET 5
#define NLME_TREE_SCALE 0.5f
/* Copy regime: 16x16 satd below this many lambdas (the same bound early P_SKIP uses). */
#define NLME_COPY_THRESH 300
/* Weight of the dependents' estimated cost, in 1/256. */
#define NLME_FUTURE_WEIGHT 128
/* Bits assumed for the mb type and ref of a dependent that codes a vector. */
#define NLME_MB_HDR_BITS 3
/* A dependent whose prediction error exceeds roughly the quantiser's own distortion codes
 * residual whatever it predicts from, so error beyond this many bits' worth is not inherited. */
#define NLME_SSD_CAP_BITS 128
#define NLME_MAX_VECTORS 10
/* Credit, in bits, for continuing a run of B_SKIP.  In bits rather than as a fraction of the
 * distortion so that it fades at low qp, where breaking a run to code residual is worth it. */
#define NLME_BSKIP_RUN_BITS 4

static int nlme_qp_offset( x264_t *h )
{
    float offset = NLME_QP_OFFSET;
    if( h->param.rc.b_mb_tree && h->fdec->b_kept_as_ref )
        offset -= NLME_TREE_SCALE * (h->fenc->f_qp_offset_aq[h->mb.i_mb_xy] - h->fenc->f_qp_offset[h->mb.i_mb_xy]);
    return x264_clip3( (int)floorf( offset + .5f ), 0, NLME_QP_OFFSET );
}

static int nlme_bskip_run_credit( x264_t *h, x264_mb_analysis_t *a, int i_bskip_cost )
{
    if( !h->param.analyse.b_nlme || h->mb.i_psy_rd ||
        h->mb.i_mb_type_left[0] != B_SKIP || h->mb.i_mb_type_top != B_SKIP )
        return 0;
    return X264_MIN( i_bskip_cost, (NLME_BSKIP_RUN_BITS * a->i_lambda2 + 128) >> 8 );
}

typedef struct
{
    int n;                              /* number of dependents */
    int mb_x[3], mb_y[3];
    int nv;                             /* number of candidate vectors */
    int16_t mv[NLME_MAX_VECTORS][2];
    int ssd[3][NLME_MAX_VECTORS];       /* luma ssd of dependent i at mv k. -2: not computed, -1: unusable */
} nlme_t;

static int nlme_add_vector( nlme_t *n, const int16_t mv[2] )
{
    for( int k = 0; k < n->nv; k++ )
        if( M32( n->mv[k] ) == M32( mv ) )
            return k;
    if( n->nv == NLME_MAX_VECTORS )
        return -1;
    int k = n->nv++;
    CP32( n->mv[k], mv );
    for( int i = 0; i < 3; i++ )
        n->ssd[i][k] = -2;
    return k;
}

/* The lookahead's motion (towards ref 0) for a macroblock, in fullres qpel. */
static int nlme_lookahead_mv( x264_t *h, int mb_xy, int16_t mv[2] )
{
    if( !h->frames.b_have_lowres )
        return 0;
    int idx = h->fenc->i_frame - h->fref[0][0]->i_frame - 1;
    if( idx < 0 || idx > h->param.i_bframe || h->fenc->lowres_mvs[0][idx][0][0] == 0x7fff )
        return 0;
    mv[0] = h->fenc->lowres_mvs[0][idx][mb_xy][0]*2;
    mv[1] = h->fenc->lowres_mvs[0][idx][mb_xy][1]*2;
    return 1;
}

static int nlme_dependent_ssd( x264_t *h, nlme_t *n, int i, int k )
{
    if( n->ssd[i][k] != -2 )
        return n->ssd[i][k];
    ALIGNED_ARRAY_32( pixel, pix,[16*16] );
    int mb_x = n->mb_x[i], mb_y = n->mb_y[i];
    int16_t *mv = n->mv[k];
    n->ssd[i][k] = -1;
    /* Stay inside the padded reference, and inside what the current row may reference
     * when frame threads are still reconstructing it. */
    if( mv[0] < -4*(16*mb_x + 24) || mv[0] > 4*(16*(h->mb.i_mb_width-1-mb_x) + 24) ||
        mv[1] < -4*(16*mb_y + 24) || mv[1] > 4*(16*(h->mb.i_mb_height-1-mb_y) + 24) ||
        mv[1] + 64*(mb_y - h->mb.i_mb_y) > h->mb.mv_max_spel[1] )
        return -1;
    x264_frame_t *ref = h->fref[0][0];
    intptr_t stride = ref->i_stride[0];
    intptr_t offset = 16*mb_x + 16*mb_y*stride;
    pixel *src[4] = { ref->filtered[0][0]+offset, ref->filtered[0][1]+offset,
                      ref->filtered[0][2]+offset, ref->filtered[0][3]+offset };
    h->mc.mc_luma( pix, 16, src, stride, mv[0], mv[1], 16, 16, &h->sh.weight[0][0] );
    pixel *fenc = h->fenc->plane[0] + 16*mb_x + 16*mb_y*h->fenc->i_stride[0];
    return n->ssd[i][k] = h->pixf.ssd[PIXEL_16x16]( fenc, h->fenc->i_stride[0], pix, 16 );
}

/* Ref and mv of 4x4 block (bx,by) as a dependent will see them.  The current macroblock is
 * (cur_ref, cur_mv); macroblocks already coded are read back from the frame; those not coded
 * yet are assumed to follow the lookahead's motion.
 * Returns the ref, -1 if the block has no usable vector, -2 if it is unavailable. */
static int nlme_neighbour( x264_t *h, int bx, int by, int cur_ref, const int16_t cur_mv[2], int16_t mv[2] )
{
    M32( mv ) = 0;
    if( bx < 0 || by < 0 || bx >= 4*h->mb.i_mb_width || by >= 4*h->mb.i_mb_height )
        return -2;
    int mb_xy = (bx>>2) + (by>>2)*h->mb.i_mb_stride;
    if( mb_xy == h->mb.i_mb_xy )
    {
        if( cur_ref < 0 )
            return -1;
        CP32( mv, cur_mv );
        return cur_ref;
    }
    if( mb_xy < h->mb.i_mb_xy )
    {
        if( h->mb.slice_table[mb_xy] != h->sh.i_first_mb )
            return -2;
        int ref = h->mb.ref[0][(bx>>1) + (by>>1)*h->mb.i_b8_stride];
        if( IS_INTRA( h->mb.type[mb_xy] ) || ref < 0 )
            return -1;
        CP32( mv, h->mb.mv[0][bx + by*h->mb.i_b4_stride] );
        return ref;
    }
    return nlme_lookahead_mv( h, mb_xy, mv ) ? 0 : -1;
}

/* The 16x16 ref 0 mv predictor and the P_SKIP vector of dependent i, given the current
 * macroblock's (cur_ref, cur_mv).  Mirrors x264_mb_predict_mv_16x16/_pskip. */
static void nlme_predict_dependent( x264_t *h, nlme_t *n, int i, int cur_ref, const int16_t cur_mv[2],
                                    int16_t mvp[2], int16_t pskip[2] )
{
    int bx = 4*n->mb_x[i], by = 4*n->mb_y[i];
    ALIGNED_4( int16_t mv_a[2] );
    ALIGNED_4( int16_t mv_b[2] );
    ALIGNED_4( int16_t mv_c[2] );
    int ref_a = nlme_neighbour( h, bx-1, by,   cur_ref, cur_mv, mv_a );
    int ref_b = nlme_neighbour( h, bx,   by-1, cur_ref, cur_mv, mv_b );
    int ref_c = n->mb_x[i]+1 < h->mb.i_mb_width ? nlme_neighbour( h, bx+4, by-1, cur_ref, cur_mv, mv_c ) : -2;
    if( ref_c == -2 )
        ref_c = nlme_neighbour( h, bx-1, by-1, cur_ref, cur_mv, mv_c );

    int count = (ref_a == 0) + (ref_b == 0) + (ref_c == 0);
    if( count == 1 )
        CP32( mvp, ref_a == 0 ? mv_a : ref_b == 0 ? mv_b : mv_c );
    else if( !count && ref_b == -2 && ref_c == -2 && ref_a != -2 )
        CP32( mvp, mv_a );
    else
        x264_median_mv( mvp, mv_a, mv_b, mv_c );

    if( ref_a == -2 || ref_b == -2 || !( (uint32_t)ref_a | M32( mv_a ) ) || !( (uint32_t)ref_b | M32( mv_b ) ) )
        M32( pskip ) = 0;
    else
        CP32( pskip, mvp );
}

/* Estimate of the RD cost (luma ssd + lambda2*bits) the dependents pay if the current
 * macroblock ends up with (cur_ref, cur_mv).  Each dependent either skips, taking the vector
 * it would then inherit, or codes the best vector of the neighbourhood against the predictor
 * it would then get. */
static int nlme_future_cost( x264_t *h, x264_mb_analysis_t *a, nlme_t *n, int cur_ref, const int16_t cur_mv[2] )
{
    int mv_range = 2*4*h->param.analyse.i_mv_range;
    int cap = (NLME_SSD_CAP_BITS * x264_lambda2_tab[h->mb.i_qp] + 128) >> 8;
    int64_t cost = 0;
    for( int i = 0; i < n->n; i++ )
    {
        ALIGNED_4( int16_t mvp[2] );
        ALIGNED_4( int16_t pskip[2] );
        nlme_predict_dependent( h, n, i, cur_ref, cur_mv, mvp, pskip );

        int best = COST_MAX;
        int k = nlme_add_vector( n, pskip );
        if( k >= 0 )
        {
            int ssd = nlme_dependent_ssd( h, n, i, k );
            if( ssd >= 0 && ssd < cap )
                best = ssd;
        }
        for( k = 0; k < n->nv; k++ )
        {
            int ssd = nlme_dependent_ssd( h, n, i, k );
            if( ssd < 0 )
                continue;
            ssd = X264_MIN( ssd, cap );
            if( ssd >= best )
                continue;
            int bits = ( a->p_cost_mv[x264_clip3( n->mv[k][0] - mvp[0], -mv_range, mv_range )]
                       + a->p_cost_mv[x264_clip3( n->mv[k][1] - mvp[1], -mv_range, mv_range )] ) / a->i_lambda
                     + NLME_MB_HDR_BITS;
            best = X264_MIN( best, ssd + ((bits * a->i_lambda2 + 128) >> 8) );
        }
        if( best < COST_MAX )
            cost += best;
    }
    return (cost * NLME_FUTURE_WEIGHT + 128) >> 8;
}

static void nlme_init( x264_t *h, nlme_t *n )
{
    static const int8_t dependents[3][2] = { {1,0}, {-1,1}, {0,1} };
    static const int8_t neighbours[3] = { -1, -8, -8+4 };
    ALIGNED_4( int16_t mv[2] );
    n->n = n->nv = 0;
    for( int i = 0; i < 3; i++ )
    {
        int mb_x = h->mb.i_mb_x + dependents[i][0];
        int mb_y = h->mb.i_mb_y + dependents[i][1];
        if( mb_x < 0 || mb_x >= h->mb.i_mb_width || mb_y >= h->mb.i_mb_height ||
            mb_x + mb_y*h->mb.i_mb_stride > h->sh.i_last_mb )
            continue;
        n->mb_x[n->n] = mb_x;
        n->mb_y[n->n] = mb_y;
        n->n++;
    }

    /* The vectors present in the neighbourhood: what skip would inherit, what the coded
     * neighbours use, and the lookahead's motion for this macroblock and its dependents. */
    nlme_add_vector( n, h->mb.cache.pskip_mv );
    for( int i = 0; i < 3; i++ )
        if( !h->mb.cache.ref[0][X264_SCAN8_0 + neighbours[i]] )
            nlme_add_vector( n, h->mb.cache.mv[0][X264_SCAN8_0 + neighbours[i]] );
    if( nlme_lookahead_mv( h, h->mb.i_mb_xy, mv ) )
        nlme_add_vector( n, mv );
    for( int i = 0; i < n->n; i++ )
        if( nlme_lookahead_mv( h, n->mb_x[i] + n->mb_y[i]*h->mb.i_mb_stride, mv ) )
            nlme_add_vector( n, mv );
}

/* Arbitrate the final decision of a P macroblock, after the normal RD mode decision has left
 * its choice in h->mb.i_type/i_partition and its RD cost in *p_cost.
 * Returns 1 if the decision was changed, in which case h->mb.i_type/i_partition, *p_cost and
 * (for P_L0) a->l0.me16x16 describe the new one. */
static int nlme_arbitrate( x264_t *h, x264_mb_analysis_t *a, int *p_cost )
{
    int cur_type = h->mb.i_type;
    int cur_partition = h->mb.i_partition;
    int b_16x16 = cur_type == P_L0 && cur_partition == D_16x16;
    int b_transform_8x8 = h->mb.b_transform_8x8;
    ALIGNED_4( int16_t pskip[2] );
    ALIGNED_4( int16_t cur_mv[2] ) = {0};
    int cur_ref = -1;
    CP32( pskip, h->mb.cache.pskip_mv );
    if( b_16x16 )
    {
        cur_ref = a->l0.me16x16.i_ref;
        CP32( cur_mv, a->l0.me16x16.mv );
        /* macroblock_encode already settles coded vs. skipped at the skip vector. */
        if( !cur_ref && M32( cur_mv ) == M32( pskip ) )
            return 0;
    }

    /* The dependents' cost can only be compared if the current choice hands them a single
     * vector (or none), i.e. it isn't split into partitions. */
    nlme_t n;
    int b_future = b_16x16 || IS_INTRA( cur_type );
    if( b_future )
    {
        nlme_init( h, &n );
        if( !cur_ref )
            nlme_add_vector( &n, cur_mv );
        b_future = n.n && n.nv > 1;
    }
    /* nlme_future_cost may append to the list; only the vectors gathered so far are candidates. */
    int nv = b_future ? n.nv : 0;

    int best = -2; /* -2: keep, -1: skip, >= 0: code that vector */
    int best_cost = *p_cost;
    int64_t best_total = (int64_t)best_cost + (b_future ? nlme_future_cost( h, a, &n, cur_ref, cur_mv ) : 0);

    if( h->i_thread_frames == 1 || pskip[1] <= h->mb.mv_max_spel[1] )
    {
        h->mb.i_type = P_SKIP;
        h->mb.i_partition = D_16x16;
        x264_macroblock_cache_ref( h, 0, 0, 4, 4, 0, 0 );
        x264_macroblock_cache_mv_ptr( h, 0, 0, 4, 4, 0, pskip );
        int cost = rd_cost_mb( h, a->i_lambda2 );
        int64_t total = cost + (b_future ? nlme_future_cost( h, a, &n, 0, pskip ) : 0);
        if( total < best_total )
        {
            best_total = total;
            best_cost = cost;
            best = -1;
        }
    }

    if( b_future )
    {
        for( int k = 0; k < nv; k++ )
        {
            ALIGNED_4( int16_t mv[2] );
            CP32( mv, n.mv[k] );
            if( M32( mv ) == M32( pskip ) || (!cur_ref && M32( mv ) == M32( cur_mv )) ||
                mv[0] < h->mb.mv_min_spel[0] || mv[0] > h->mb.mv_max_spel[0] ||
                mv[1] < h->mb.mv_min_spel[1] || mv[1] > h->mb.mv_max_spel[1] )
                continue;
            h->mb.i_type = P_L0;
            h->mb.i_partition = D_16x16;
            h->mb.b_transform_8x8 = b_transform_8x8;
            x264_macroblock_cache_ref( h, 0, 0, 4, 4, 0, 0 );
            x264_macroblock_cache_mv_ptr( h, 0, 0, 4, 4, 0, mv );
            int cost = rd_cost_mb( h, a->i_lambda2 );
            int64_t total = cost + nlme_future_cost( h, a, &n, 0, mv );
            if( total < best_total )
            {
                best_total = total;
                best_cost = cost;
                best = k;
            }
        }
        h->mb.b_transform_8x8 = b_transform_8x8;
    }

    if( best == -2 )
    {
        h->mb.i_type = cur_type;
        h->mb.i_partition = cur_partition;
        return 0;
    }

    *p_cost = best_cost;
    h->mb.i_partition = D_16x16;
    if( best == -1 )
        h->mb.i_type = P_SKIP;
    else
    {
        h->mb.i_type = P_L0;
        a->l0.me16x16.i_ref = 0;
        CP32( a->l0.me16x16.mv, n.mv[best] );
        CP32( h->mb.mvr[0][0][h->mb.i_mb_xy], n.mv[best] );
    }
    return 1;
}
