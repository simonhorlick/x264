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
 * --nlme accounts for both.  In P-frames:
 *
 *  1. The analysis before RD (motion search, and with it the SATD-based choice of refs,
 *     partitions and intra modes, which share a->i_lambda) uses a lambda below the one
 *     implied by the quantiser (mb_analyse_init_qp), so that a slightly more accurate vector
 *     is not rejected for a few bits that the frames predicting from it would repay.
 *  2. For macroblocks in the "copy regime" described above, the RD lambda is lowered the
 *     same way (not with psy-RD, which already spends bits there), and the final decision is
 *     arbitrated between the greedy result, P_SKIP,
 *     and coding one of the vectors found in the neighbourhood (including the lookahead's
 *     motion for this block and for its dependents).  Each option is scored by its real RD
 *     cost plus an estimate of what the dependents then pay (nlme_future_cost).
 *     Early P_SKIP detection is the greedy shortcut around exactly this decision, so it is
 *     not used: skip is chosen by the arbitration instead.
 *
 * In B-frames, and across frames:
 *
 *  3. In B-frames with spatial direct prediction, a macroblock's refs and vectors decide what
 *     its dependents get as their direct (and skip) prediction.  The 16x16 options are
 *     arbitrated by RD cost plus what the dependents then pay (nlme_b_arbitrate).
 *  4. The RD cost leaves out mb_skip_flag, whose context is whether the left and top
 *     macroblocks are skipped: inside a run of skips, not skipping costs several bits.
 *     B_SKIP is credited with the difference (nlme_bskip_flag_credit).
 *
 *  5. Seeding.  A skipped macroblock in the row with nothing above it inherits its vector
 *     straight from its left neighbour, and every row below inherits from the rows above, so
 *     that row decides the skip/direct vectors of the whole frame.  The standard starts it
 *     with a zero vector, and in B-frames also forces zero wherever the co-located macroblock
 *     of the next reference is static.  In a pan this leaves most of a B-frame predicted with
 *     no motion, which each macroblock on its own judges good enough.  So the decision is
 *     made for the frame: if the frame as a whole gains more from inheriting the dominant
 *     lookahead motion than seeds cost, that motion is coded wherever the seed row would
 *     inherit something else (nlme_b_seed), and P macroblocks in a frame with a dominant
 *     motion are charged for being left static (nlme_static_penalty).
 *
 * Parts 2 to 5 need RD mode decision (subme >= 6), progressive frames and no sliced threads.
 * With psy-RD the dependents' estimates carry the same psy term as the RD costs they are added
 * to (nlme_psy); only the skip flag credit of part 4 stays off, as psy-RD's strength was tuned
 * with that flag left out.
 *
 * Parts 2 and 5 use the lookahead's motion vectors, so --nlme keeps the lookahead's motion
 * search running in a second pass and on the frame's border macroblocks.  With no lookahead
 * at all (CQP with nothing that needs one) there is no dominant motion: the static penalty
 * and the seeding do nothing, and the arbitration only has the neighbourhood's vectors. */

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
/* B-frames: bits assumed for a dependent that codes its own motion instead of using direct. */
#define NLME_B_CODED_BITS 12
/* B-frames: only options within this many bits of the RD winner are arbitrated. */
#define NLME_B_REACH_BITS 64
/* Seeding: a dominant motion must be the lookahead vector of at least this share of the frame. */
#define NLME_SEED_MIN_SHARE 15
/* Seeding: tolerance, in qpel, between an inherited vector and the seed. */
#define NLME_SEED_TOLERANCE 3
/* Seeding: a seed may cost this many bits more than the choice it replaces. */
#define NLME_SEED_MAX_BITS 64
/* Seeding: at least this share of the sampled macroblocks must move with the dominant motion. */
#define NLME_SEED_MIN_AGREE 40

static int nlme_qp_offset( x264_t *h )
{
    float offset = NLME_QP_OFFSET;
    if( h->param.rc.b_mb_tree && h->fdec->b_kept_as_ref )
        offset -= NLME_TREE_SCALE * (h->fenc->f_qp_offset_aq[h->mb.i_mb_xy] - h->fenc->f_qp_offset[h->mb.i_mb_xy]);
    return x264_clip3( (int)floorf( offset + .5f ), 0, NLME_QP_OFFSET );
}

/* RD cost of coding mb_skip_flag = b_skip for the current macroblock. */
static int nlme_skip_flag_cost( x264_t *h, int i_lambda2, int b_skip )
{
    int ctx = h->mb.cache.i_neighbour_skip + (h->sh.i_type == SLICE_TYPE_P ? 11 : 24);
    return ( (uint64_t)x264_cabac_entropy[h->cabac.state[ctx] ^ b_skip] * i_lambda2 + 32768 ) >> 16;
}

/* How much cheaper mb_skip_flag makes B_SKIP than any other type, as RD cost. */
static int nlme_bskip_flag_credit( x264_t *h, x264_mb_analysis_t *a, int i_bskip_cost )
{
    if( !h->param.analyse.b_nlme || !h->param.b_cabac || h->mb.i_psy_rd )
        return 0;
    int credit = nlme_skip_flag_cost( h, a->i_lambda2, 0 ) - nlme_skip_flag_cost( h, a->i_lambda2, 1 );
    return X264_MIN( credit, i_bskip_cost );
}

typedef struct
{
    int n;                              /* number of dependents */
    int mb_x[3], mb_y[3];
    int nv;                             /* number of vectors */
    int nc;                             /* the first nc are candidates for the dependents to code */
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

/* The psy-RD part of the distortion of a prediction, as ssd_plane measures it, so that a
 * dependent's estimate is in the same terms as the RD costs it is added to. */
static int nlme_psy( x264_t *h, int size, pixel *pred, intptr_t i_pred, pixel *fenc, intptr_t i_fenc )
{
    if( !h->mb.i_psy_rd )
        return 0;
    uint64_t pred_acs = h->pixf.hadamard_ac[size]( pred, i_pred );
    uint64_t fenc_acs = h->pixf.hadamard_ac[size]( fenc, i_fenc );
    int satd = ( abs( (int32_t)pred_acs - (int32_t)fenc_acs )
               + abs( (int32_t)(pred_acs>>32) - (int32_t)(fenc_acs>>32) ) ) >> 1;
    int64_t psy = ((int64_t)satd * h->mb.i_psy_rd * h->mb.i_psy_rd_lambda + 128) >> 8;
    return X264_MIN( psy, COST_MAX/4 );
}

/* Distortion of macroblock (mb_x,mb_y) predicted from ref 0 at mv, -1 if mv is unusable. */
static int nlme_mv_ssd( x264_t *h, int mb_x, int mb_y, const int16_t mv[2] )
{
    ALIGNED_ARRAY_32( pixel, pix,[16*16] );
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
    return h->pixf.ssd[PIXEL_16x16]( fenc, h->fenc->i_stride[0], pix, 16 )
         + nlme_psy( h, PIXEL_16x16, pix, 16, fenc, h->fenc->i_stride[0] );
}

static int nlme_dependent_ssd( x264_t *h, nlme_t *n, int i, int k )
{
    if( n->ssd[i][k] == -2 )
        n->ssd[i][k] = nlme_mv_ssd( h, n->mb_x[i], n->mb_y[i], n->mv[k] );
    return n->ssd[i][k];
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

        /* The skip vector is only cached in the list: every option has to be scored against
         * the same candidates, however many skip vectors the options before it brought. */
        int best = COST_MAX;
        int k = nlme_add_vector( n, pskip );
        int ssd_skip = k >= 0 ? nlme_dependent_ssd( h, n, i, k ) : nlme_mv_ssd( h, n->mb_x[i], n->mb_y[i], pskip );
        if( ssd_skip >= 0 && ssd_skip < cap )
            best = ssd_skip;
        for( k = 0; k < n->nc; k++ )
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

static void nlme_frame_motion( x264_t *h );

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
    nlme_frame_motion( h );
    if( !h->fenc->nlme_ref[0] )
        nlme_add_vector( n, h->fenc->nlme_mv[0] );
    for( int i = 0; i < n->n; i++ )
        if( nlme_lookahead_mv( h, n->mb_x[i] + n->mb_y[i]*h->mb.i_mb_stride, mv ) )
            nlme_add_vector( n, mv );
}

static int nlme_cmp_u32( const void *a, const void *b )
{
    uint32_t x = *(const uint32_t*)a, y = *(const uint32_t*)b;
    return x < y ? -1 : x > y;
}

/* The frame's dominant motion towards the nearest reference of a list, in fullres qpel: the
 * lookahead vector with the most macroblocks within one lowres qpel step of it, if that is
 * enough of the frame.  The tolerance matters: the lookahead's vectors jitter around the true
 * motion, while a still region reports exactly zero and would otherwise win the count. */
static int nlme_dominant_mv( x264_t *h, int list, int16_t mv[2] )
{
    if( !h->frames.b_have_lowres || !h->i_ref[list] )
        return 0;
    int idx = list ? h->fref[1][0]->i_frame - h->fenc->i_frame - 1
                   : h->fenc->i_frame - h->fref[0][0]->i_frame - 1;
    if( idx < 0 || idx > h->param.i_bframe || h->fenc->lowres_mvs[list][idx][0][0] == 0x7fff )
        return 0;
    int16_t (*lmv)[2] = h->fenc->lowres_mvs[list][idx];
    int n = h->mb.i_mb_count;
    uint32_t *v = x264_malloc( n * sizeof(uint32_t) );
    if( !v )
        return 0;
    for( int i = 0; i < n; i++ )
        v[i] = M32( lmv[i] );
    qsort( v, n, sizeof(uint32_t), nlme_cmp_u32 );
    /* the few most frequent exact values are the candidates */
    uint32_t cand[4] = {0};
    int cand_n[4] = {0};
    for( int i = 0; i < n; )
    {
        int j = i;
        while( j < n && v[j] == v[i] )
            j++;
        for( int k = 0; k < 4; k++ )
            if( j - i > cand_n[k] )
            {
                for( int m = 3; m > k; m-- )
                {
                    cand[m] = cand[m-1];
                    cand_n[m] = cand_n[m-1];
                }
                cand[k] = v[i];
                cand_n[k] = j - i;
                break;
            }
        i = j;
    }
    x264_free( v );
    int best_near = 0;
    ALIGNED_4( int16_t best[2] ) = {0};
    for( int k = 0; k < 4 && cand_n[k]; k++ )
    {
        ALIGNED_4( int16_t t[2] );
        M32( t ) = cand[k];
        int n_near = 0;
        for( int i = 0; i < n; i++ )
            n_near += abs( lmv[i][0] - t[0] ) <= 1 && abs( lmv[i][1] - t[1] ) <= 1;
        if( n_near > best_near )
        {
            best_near = n_near;
            CP32( best, t );
        }
    }
    if( best_near * 100 < n * NLME_SEED_MIN_SHARE )
        return 0;
    mv[0] = best[0]*2;
    mv[1] = best[1]*2;
    return 1;
}

/* The frame's dominant motion per list, found once per frame. */
static void nlme_frame_motion( x264_t *h )
{
    x264_frame_t *f = h->fenc;
    if( f->i_nlme_tag == f->i_frame+1 )
        return;
    f->i_nlme_tag = f->i_frame+1;
    f->b_nlme_seed = -1;
    for( int l = 0; l < 2; l++ )
        f->nlme_ref[l] = l <= (h->sh.i_type == SLICE_TYPE_B) && nlme_dominant_mv( h, l, f->nlme_mv[l] ) ? 0 : -1;
}

/* A P macroblock that is (nearly) static on ref 0 sets col_zero_flag for the B-frames that use
 * this frame as their first list1 reference: their direct vectors are forced to zero there,
 * which breaks the cascade of inherited motion and spreads from there.  In a frame whose
 * dominant motion is a pixel per frame or more, that costs each of those B-frames a coded
 * vector or a wrong one.  A macroblock that really is static stays so: everything else then
 * predicts it far worse than this costs.  Returns the cost if (ref, mv) would cause it. */
static int nlme_static_penalty( x264_t *h, x264_mb_analysis_t *a, int ref, const int16_t mv[2] )
{
    int b_frames = X264_MIN( h->param.i_bframe, 3 );
    if( !a->b_nlme_rd || !b_frames || ref || abs( mv[0] ) > 1 || abs( mv[1] ) > 1 )
        return 0;
    nlme_frame_motion( h );
    x264_frame_t *f = h->fenc;
    int dist = f->i_frame - h->fref[0][0]->i_frame;
    if( f->nlme_ref[0] || (abs( f->nlme_mv[0][0] ) <= 4*dist && abs( f->nlme_mv[0][1] ) <= 4*dist) )
        return 0;
    return (b_frames * NLME_B_CODED_BITS * a->i_lambda2 + 128) >> 8;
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
        if( !cur_ref && M32( cur_mv ) == M32( pskip ) && !nlme_static_penalty( h, a, 0, pskip ) )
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
    n.nc = nv;

    int best = -2; /* -2: keep, -1: skip, >= 0: code that vector */
    int best_cost = *p_cost;
    int64_t best_total = (int64_t)best_cost + (b_future ? nlme_future_cost( h, a, &n, cur_ref, cur_mv ) : 0);
    if( b_16x16 )
        best_total += nlme_static_penalty( h, a, cur_ref, cur_mv );

    if( h->i_thread_frames == 1 || pskip[1] <= h->mb.mv_max_spel[1] )
    {
        h->mb.i_type = P_SKIP;
        h->mb.i_partition = D_16x16;
        x264_macroblock_cache_ref( h, 0, 0, 4, 4, 0, 0 );
        x264_macroblock_cache_mv_ptr( h, 0, 0, 4, 4, 0, pskip );
        int cost = rd_cost_mb( h, a->i_lambda2 );
        int64_t total = cost + (b_future ? nlme_future_cost( h, a, &n, 0, pskip ) : 0) + nlme_static_penalty( h, a, 0, pskip );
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
            int64_t total = cost + nlme_future_cost( h, a, &n, 0, mv ) + nlme_static_penalty( h, a, 0, mv );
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

/*****************************************************************************
 * B-frames: arbitration between the 16x16 options by what they do to the spatial direct
 * prediction of the macroblocks that follow.
 *****************************************************************************/
/* What the current macroblock hands to its dependents: refs and mvs of both lists at its
 * top-right 4x4 block (seen by the right neighbour) and bottom-left one (seen by the two below). */
typedef struct
{
    int8_t ref[2][2];       /* [position][list] */
    int16_t mv[2][2][2];
} nlme_bstate_t;

static int nlme_b_lookahead_mv( x264_t *h, int list, int mb_xy, int16_t mv[2] )
{
    if( !h->frames.b_have_lowres || !h->i_ref[list] )
        return 0;
    int idx = list ? h->fref[1][0]->i_frame - h->fenc->i_frame - 1
                   : h->fenc->i_frame - h->fref[0][0]->i_frame - 1;
    if( idx < 0 || idx > h->param.i_bframe || h->fenc->lowres_mvs[list][idx][0][0] == 0x7fff )
        return 0;
    mv[0] = h->fenc->lowres_mvs[list][idx][mb_xy][0]*2;
    mv[1] = h->fenc->lowres_mvs[list][idx][mb_xy][1]*2;
    return 1;
}

static int nlme_b_neighbour( x264_t *h, int bx, int by, int list, const nlme_bstate_t *cur, int16_t mv[2] )
{
    M32( mv ) = 0;
    if( bx < 0 || by < 0 || bx >= 4*h->mb.i_mb_width || by >= 4*h->mb.i_mb_height )
        return -2;
    int mb_xy = (bx>>2) + (by>>2)*h->mb.i_mb_stride;
    if( mb_xy == h->mb.i_mb_xy )
    {
        int pos = (by&3) == 3;
        if( cur->ref[pos][list] < 0 )
            return -1;
        CP32( mv, cur->mv[pos][list] );
        return cur->ref[pos][list];
    }
    if( mb_xy < h->mb.i_mb_xy )
    {
        if( h->mb.slice_table[mb_xy] != h->sh.i_first_mb )
            return -2;
        int ref = h->mb.ref[list][(bx>>1) + (by>>1)*h->mb.i_b8_stride];
        if( IS_INTRA( h->mb.type[mb_xy] ) || ref < 0 )
            return -1;
        CP32( mv, h->mb.mv[list][bx + by*h->mb.i_b4_stride] );
        return ref;
    }
    return nlme_b_lookahead_mv( h, list, mb_xy, mv ) ? 0 : -1;
}

/* Luma ssd of macroblock (mb_x,mb_y) predicted with the given refs/mvs per 8x8 block.
 * Returns -1 if a vector is unusable. */
static int nlme_b_pred_ssd( x264_t *h, int mb_x, int mb_y, int8_t ref[2], int16_t mv[4][2][2] )
{
    ALIGNED_ARRAY_32( pixel, pix,[2],[8*16] );
    int ssd = 0;
    for( int l = 0; l < 2; l++ )
    {
        if( ref[l] < 0 )
            continue;
        if( ref[l] >= h->mb.pic.i_fref[l] )
            return -1;
        for( int i8 = 0; i8 < 4; i8++ )
        {
            int16_t *m = mv[i8][l];
            if( m[0] < -4*(16*mb_x + 24) || m[0] > 4*(16*(h->mb.i_mb_width-1-mb_x) + 24) ||
                m[1] < -4*(16*mb_y + 24) || m[1] > 4*(16*(h->mb.i_mb_height-1-mb_y) + 24) ||
                m[1] + 64*(mb_y - h->mb.i_mb_y) > h->mb.mv_max_spel[1] )
                return -1;
        }
    }
    for( int i8 = 0; i8 < 4; i8++ )
    {
        int x = 16*mb_x + 8*(i8&1), y = 16*mb_y + 8*(i8>>1);
        int n = 0;
        for( int l = 0; l < 2; l++ )
        {
            if( ref[l] < 0 )
                continue;
            x264_frame_t *r = h->fref[l][ref[l]];
            intptr_t stride = r->i_stride[0];
            intptr_t offset = x + y*stride;
            pixel *src[4] = { r->filtered[0][0]+offset, r->filtered[0][1]+offset,
                              r->filtered[0][2]+offset, r->filtered[0][3]+offset };
            h->mc.mc_luma( pix[n], 16, src, stride, mv[i8][l][0], mv[i8][l][1], 8, 8, x264_weight_none );
            n++;
        }
        if( n == 2 )
            h->mc.avg[PIXEL_8x8]( pix[0], 16, pix[0], 16, pix[1], 16, h->mb.bipred_weight[ref[0]][ref[1]] );
        pixel *fenc = h->fenc->plane[0] + x + y*h->fenc->i_stride[0];
        ssd += h->pixf.ssd[PIXEL_8x8]( fenc, h->fenc->i_stride[0], pix[0], 16 )
             + nlme_psy( h, PIXEL_8x8, pix[0], 16, fenc, h->fenc->i_stride[0] );
    }
    return ssd;
}

/* Luma ssd of dependent (mb_x,mb_y) under the spatial direct prediction it gets when the
 * current macroblock is in state cur.  Mirrors mb_predict_mv_direct16x16_spatial. */
static void nlme_b_direct_pred( x264_t *h, int mb_x, int mb_y, const nlme_bstate_t *cur, int8_t ref[2], int16_t mv[4][2][2] )
{
    int bx = 4*mb_x, by = 4*mb_y;
    ALIGNED_ARRAY_8( int16_t, dmv,[2],[2] );
    for( int l = 0; l < 2; l++ )
    {
        ALIGNED_4( int16_t mv_a[2] );
        ALIGNED_4( int16_t mv_b[2] );
        ALIGNED_4( int16_t mv_c[2] );
        int ref_a = nlme_b_neighbour( h, bx-1, by,   l, cur, mv_a );
        int ref_b = nlme_b_neighbour( h, bx,   by-1, l, cur, mv_b );
        int ref_c = mb_x+1 < h->mb.i_mb_width ? nlme_b_neighbour( h, bx+4, by-1, l, cur, mv_c ) : -2;
        if( ref_c == -2 )
            ref_c = nlme_b_neighbour( h, bx-1, by-1, l, cur, mv_c );
        int i_ref = (int)X264_MIN3( (unsigned)ref_a, (unsigned)ref_b, (unsigned)ref_c );
        if( i_ref < 0 )
        {
            i_ref = -1;
            M32( dmv[l] ) = 0;
        }
        else
        {
            int count = (ref_a == i_ref) + (ref_b == i_ref) + (ref_c == i_ref);
            if( count > 1 )
                x264_median_mv( dmv[l], mv_a, mv_b, mv_c );
            else
                CP32( dmv[l], ref_a == i_ref ? mv_a : ref_b == i_ref ? mv_b : mv_c );
        }
        ref[l] = i_ref;
    }
    if( ref[0] < 0 && ref[1] < 0 )
        ref[0] = ref[1] = 0;
    for( int i8 = 0; i8 < 4; i8++ )
    {
        CP32( mv[i8][0], dmv[0] );
        CP32( mv[i8][1], dmv[1] );
    }

    /* col_zero_flag */
    x264_frame_t *col = h->fref[1][0];
    int mb_xy = mb_x + mb_y*h->mb.i_mb_stride;
    if( M64( dmv ) && !IS_INTRA( col->mb_type[mb_xy] ) && !(ref[0] && ref[1]) )
    {
        int partition = col->mb_partition[mb_xy];
        int max_i8 = (D_16x16 - partition) + 1;
        int step = (partition == D_16x8) + 1;
        int width = 2 >> ((D_16x16 - partition)&1);
        int height = 2 >> ((D_16x16 - partition)>>1);
        int8_t *l1ref0 = &col->ref[0][2*mb_x + 2*mb_y*h->mb.i_b8_stride];
        int8_t *l1ref1 = &col->ref[1][2*mb_x + 2*mb_y*h->mb.i_b8_stride];
        int16_t (*l1mv[2])[2] = { &col->mv[0][bx + by*h->mb.i_b4_stride], &col->mv[1][bx + by*h->mb.i_b4_stride] };
        for( int i8 = 0; i8 < max_i8; i8 += step )
        {
            int x8 = i8&1, y8 = i8>>1;
            int o8 = x8 + y8*h->mb.i_b8_stride;
            int o4 = 3*x8 + 3*y8*h->mb.i_b4_stride;
            int idx;
            if( l1ref0[o8] == 0 )
                idx = 0;
            else if( l1ref0[o8] < 0 && l1ref1[o8] == 0 )
                idx = 1;
            else
                continue;
            if( abs( l1mv[idx][o4][0] ) <= 1 && abs( l1mv[idx][o4][1] ) <= 1 )
                for( int yy = y8; yy < y8+height; yy++ )
                    for( int xx = x8; xx < x8+width; xx++ )
                    {
                        if( ref[0] == 0 ) M32( mv[xx+2*yy][0] ) = 0;
                        if( ref[1] == 0 ) M32( mv[xx+2*yy][1] ) = 0;
                    }
        }
    }
}

static int nlme_b_direct_ssd( x264_t *h, int mb_x, int mb_y, const nlme_bstate_t *cur )
{
    int8_t ref[2];
    ALIGNED_ARRAY_8( int16_t, mv,[4],[2][2] );
    nlme_b_direct_pred( h, mb_x, mb_y, cur, ref, mv );
    return nlme_b_pred_ssd( h, mb_x, mb_y, ref, mv );
}

typedef struct
{
    int n;
    int mb_x[3], mb_y[3];
    int alt[3];             /* cost of the dependent coding its own motion instead */
} nlme_bdeps_t;

static void nlme_b_init( x264_t *h, x264_mb_analysis_t *a, nlme_bdeps_t *d )
{
    static const int8_t dependents[3][2] = { {1,0}, {-1,1}, {0,1} };
    int cap = (NLME_SSD_CAP_BITS * x264_lambda2_tab[h->mb.i_qp] + 128) >> 8;
    d->n = 0;
    for( int i = 0; i < 3; i++ )
    {
        int mb_x = h->mb.i_mb_x + dependents[i][0];
        int mb_y = h->mb.i_mb_y + dependents[i][1];
        int mb_xy = mb_x + mb_y*h->mb.i_mb_stride;
        if( mb_x < 0 || mb_x >= h->mb.i_mb_width || mb_y >= h->mb.i_mb_height || mb_xy > h->sh.i_last_mb )
            continue;
        /* its own motion: the lookahead's vectors, bi-predicted where both exist */
        int8_t ref[2];
        ALIGNED_ARRAY_8( int16_t, mv,[4],[2][2] );
        for( int l = 0; l < 2; l++ )
        {
            ref[l] = nlme_b_lookahead_mv( h, l, mb_xy, mv[0][l] ) ? 0 : -1;
            for( int i8 = 1; i8 < 4; i8++ )
                CP32( mv[i8][l], mv[0][l] );
        }
        int ssd = ref[0] < 0 && ref[1] < 0 ? -1 : nlme_b_pred_ssd( h, mb_x, mb_y, ref, mv );
        d->alt[d->n] = X264_MIN( ssd < 0 ? cap : ssd, cap ) + ((NLME_B_CODED_BITS * a->i_lambda2 + 128) >> 8);
        d->mb_x[d->n] = mb_x;
        d->mb_y[d->n] = mb_y;
        d->n++;
    }
}

static int nlme_b_future_cost( x264_t *h, nlme_bdeps_t *d, const nlme_bstate_t *cur )
{
    int cost = 0;
    for( int i = 0; i < d->n; i++ )
    {
        int ssd = nlme_b_direct_ssd( h, d->mb_x[i], d->mb_y[i], cur );
        cost += ssd < 0 ? d->alt[i] : X264_MIN( ssd, d->alt[i] );
    }
    return cost;
}

static void nlme_b_state( nlme_bstate_t *s, int ref0, const int16_t *mv0, int ref1, const int16_t *mv1 )
{
    for( int pos = 0; pos < 2; pos++ )
    {
        s->ref[pos][0] = ref0;
        s->ref[pos][1] = ref1;
        M32( s->mv[pos][0] ) = ref0 >= 0 ? M32( mv0 ) : 0;
        M32( s->mv[pos][1] ) = ref1 >= 0 ? M32( mv1 ) : 0;
    }
}

/* Estimate of the luma ssd of a macroblock predicted from the nearest reference of each used
 * list with the given vectors, measured on the half-size source pictures (whole pixels there,
 * no weights) and scaled to full size.  Unlike nlme_b_pred_ssd this needs nothing from the
 * reconstructed references, so it works for any row at any time. */
static int nlme_src_ssd( x264_t *h, int mb_x, int mb_y, const int8_t ref[2], int16_t mv[2][2] )
{
    x264_frame_t *f = h->fenc;
    int w = f->i_width_lowres, lines = f->i_lines_lowres;
    pixel *plane[2];
    int dx[2], dy[2], n = 0;
    for( int l = 0; l < 2; l++ )
        if( ref[l] >= 0 )
        {
            plane[n] = h->fref[l][0]->nlme_src;
            dx[n] = (mv[l][0] + (mv[l][0] >= 0 ? 4 : -4)) / 8;
            dy[n] = (mv[l][1] + (mv[l][1] >= 0 ? 4 : -4)) / 8;
            n++;
        }
    int ssd = 0;
    for( int y = 8*mb_y; y < X264_MIN( 8*mb_y+8, lines ); y++ )
    {
        pixel *src = f->lowres[0] + y*f->i_stride_lowres;
        for( int x = 8*mb_x; x < X264_MIN( 8*mb_x+8, w ); x++ )
        {
            int p = plane[0][x264_clip3( x+dx[0], 0, w-1 ) + x264_clip3( y+dy[0], 0, lines-1 )*w];
            if( n == 2 )
                p = (p + plane[1][x264_clip3( x+dx[1], 0, w-1 ) + x264_clip3( y+dy[1], 0, lines-1 )*w] + 1) >> 1;
            ssd += (src[x] - p) * (src[x] - p);
        }
    }
    return ssd * 4;
}

/* Frame-level seed decision: would the frame as a whole gain more from inheriting the dominant
 * motion through direct prediction, rather than the zero vector the cascade otherwise starts
 * from, than it costs to code seeds along the row with nothing above it?  Estimated on a
 * subsampled grid, over the macroblocks for which skipping with a zero vector is cheaper than
 * coding the lookahead's motion: those are the ones that would silently keep the wrong motion. */
static int nlme_b_frame_seed( x264_t *h, x264_mb_analysis_t *a )
{
    x264_frame_t *f = h->fenc;
    nlme_frame_motion( h );
    /* every slice has its own seed row, and is judged on its own macroblocks */
    if( f->b_nlme_seed >= 0 && f->i_nlme_seed_slice == h->sh.i_first_mb )
        return f->b_nlme_seed;
    f->i_nlme_seed_slice = h->sh.i_first_mb;
    f->b_nlme_seed = 0;
    /* the dominant motion has to be a pixel per frame or more in some list */
    int b_moving = 0;
    for( int l = 0; l < 2; l++ )
    {
        if( !h->fref[l][0]->nlme_src )
            return 0;
        int dist = l ? h->fref[1][0]->i_frame - f->i_frame : f->i_frame - h->fref[0][0]->i_frame;
        b_moving |= !f->nlme_ref[l] && (abs( f->nlme_mv[l][0] ) >= 4*dist || abs( f->nlme_mv[l][1] ) >= 4*dist);
    }
    if( !b_moving )
        return 0;
    int cap = (NLME_SSD_CAP_BITS * x264_lambda2_tab[h->mb.i_qp] + 128) >> 8;
    int bits = (NLME_B_CODED_BITS * a->i_lambda2 + 128) >> 8;
    static const int8_t zero_ref[2] = { 0, 0 };
    ALIGNED_ARRAY_8( int16_t, zero_mv,[2],[2] ) = {{0}};
    int64_t gain = 0;
    int n = 0, n_agree = 0;
    for( int mb_y = h->mb.i_mb_y; mb_y < h->mb.i_mb_height; mb_y += 2 )
        for( int mb_x = (mb_y>>1)&1; mb_x < h->mb.i_mb_width; mb_x += 2 )
        {
            int mb_xy = mb_x + mb_y*h->mb.i_mb_stride;
            if( mb_xy > h->sh.i_last_mb )
                break;
            int seeded = nlme_src_ssd( h, mb_x, mb_y, f->nlme_ref, f->nlme_mv );
            int zero = nlme_src_ssd( h, mb_x, mb_y, zero_ref, zero_mv );
            int8_t lref[2];
            ALIGNED_ARRAY_8( int16_t, lmv,[2],[2] );
            for( int l = 0; l < 2; l++ )
                lref[l] = nlme_b_lookahead_mv( h, l, mb_xy, lmv[l] ) ? 0 : -1;
            int coded = lref[0] < 0 && lref[1] < 0 ? cap : X264_MIN( nlme_src_ssd( h, mb_x, mb_y, lref, lmv ), cap );
            coded += bits;
            /* Only macroblocks that would settle for the zero vector, and are better off with
             * the dominant motion, count.  One that would code its own motion hands that on
             * and needs no seed, and so does a region that really is still: its zero vectors
             * spread inwards from its edge the same way. */
            if( zero <= coded )
                gain += zero - X264_MIN( seeded, coded );
            int b_agree = 1;
            for( int l = 0; l < 2; l++ )
                if( !lref[l] && !f->nlme_ref[l] )
                    b_agree &= abs( lmv[l][0] - f->nlme_mv[l][0] ) <= 4 && abs( lmv[l][1] - f->nlme_mv[l][1] ) <= 4;
            n_agree += b_agree;
            n++;
        }
    if( n < 8 )
        return 0;
    int n_left = h->sh.i_last_mb + 1 - h->mb.i_mb_xy;
    f->b_nlme_seed = gain * n_left / n > (int64_t)h->mb.i_mb_width * bits && n_agree * 100 >= n * NLME_SEED_MIN_AGREE;
    return f->b_nlme_seed;
}

/* Is this macroblock on the seed row (nothing above it), in a frame worth seeding, about to
 * inherit something other than the frame's dominant motion? */
static int nlme_b_misseeded( x264_t *h, x264_mb_analysis_t *a )
{
    if( !a->b_nlme_rd || (h->mb.i_neighbour & MB_TOP) || !h->sh.b_direct_spatial_mv_pred || !a->b_direct_available ||
        !nlme_b_frame_seed( h, a ) )
        return 0;
    x264_frame_t *f = h->fenc;
    for( int l = 0; l < 2; l++ )
        if( !f->nlme_ref[l] && !h->mb.cache.direct_ref[l][0] &&
            ( abs( h->mb.cache.direct_mv[l][0][0] - f->nlme_mv[l][0] ) > NLME_SEED_TOLERANCE ||
              abs( h->mb.cache.direct_mv[l][0][1] - f->nlme_mv[l][1] ) > NLME_SEED_TOLERANCE ) )
            return 1;
    return 0;
}

static void analyse_update_cache( x264_t *h, x264_mb_analysis_t *a );

/* Code the frame's dominant motion in a mis-seeded macroblock, as the 16x16 type that uses the
 * lists it exists for.  The frame-level decision assumed a seed costs about a coded vector; a
 * macroblock where it costs far more than the choice it replaces (a static band along the top
 * of a panning frame, say) is left alone, and the next one tries again.
 * Returns 1 if it was done; *p_type and *p_cost then describe it. */
static int nlme_b_seed( x264_t *h, x264_mb_analysis_t *a, int *p_type, int *p_cost )
{
    x264_frame_t *f = h->fenc;
    int type = !f->nlme_ref[0] && !f->nlme_ref[1] ? B_BI_BI : !f->nlme_ref[0] ? B_L0_L0 : B_L1_L1;
    x264_me_t *m[2] = { type == B_BI_BI ? &a->l0.bi16x16 : &a->l0.me16x16,
                        type == B_BI_BI ? &a->l1.bi16x16 : &a->l1.me16x16 };
    for( int l = 0; l < 2; l++ )
    {
        if( f->nlme_ref[l] )
            continue;
        /* the me structs are set up for the ref they were searched on */
        if( m[l]->i_ref ||
            f->nlme_mv[l][0] < h->mb.mv_min_spel[0] || f->nlme_mv[l][0] > h->mb.mv_max_spel[0] ||
            f->nlme_mv[l][1] < h->mb.mv_min_spel[1] || f->nlme_mv[l][1] > h->mb.mv_max_spel[1] )
            return 0;
    }
    ALIGNED_ARRAY_8( int16_t, old_mv,[2],[2] );
    int old_type = h->mb.i_type, old_partition = h->mb.i_partition;
    for( int l = 0; l < 2; l++ )
        if( !f->nlme_ref[l] )
        {
            CP32( old_mv[l], m[l]->mv );
            CP32( m[l]->mv, f->nlme_mv[l] );
        }
    h->mb.i_type = type;
    h->mb.i_partition = D_16x16;
    analyse_update_cache( h, a );
    int cost = rd_cost_mb( h, a->i_lambda2 );
    if( cost > *p_cost + ((NLME_SEED_MAX_BITS * a->i_lambda2 + 128) >> 8) )
    {
        for( int l = 0; l < 2; l++ )
            if( !f->nlme_ref[l] )
                CP32( m[l]->mv, old_mv[l] );
        h->mb.i_type = old_type;
        h->mb.i_partition = old_partition;
        return 0;
    }
    *p_cost = cost;
    *p_type = type;
    a->b_nlme_seeded = 1;
    return 1;
}

/* Final arbitration of a B macroblock.  A mis-seeded one codes the seed.  Otherwise, if the RD
 * winner is a 16x16 option, pick among the 16x16 options whose RD cost is known by RD cost plus
 * the dependents' cost.  Returns 1 if *p_type and *p_cost now describe a 16x16 type. */
static int nlme_b_arbitrate( x264_t *h, x264_mb_analysis_t *a, int *p_type, int *p_cost, int i_partition, int i_bskip_cost )
{
    if( !h->sh.b_direct_spatial_mv_pred || !a->b_direct_available )
        return 0;
    if( nlme_b_misseeded( h, a ) && nlme_b_seed( h, a, p_type, p_cost ) )
        return 1;
    if( i_partition != D_16x16 )
        return 0;
    static const uint8_t type[5] = { B_SKIP, B_DIRECT, B_L0_L0, B_L1_L1, B_BI_BI };
    int cost[5] = { i_bskip_cost, a->i_rd16x16direct, a->l0.i_rd16x16, a->l1.i_rd16x16, a->i_rd16x16bi };
    nlme_bstate_t state[5];
    /* skip and direct hand on the direct vectors, which can differ per 8x8 block */
    for( int l = 0; l < 2; l++ )
    {
        state[0].ref[0][l] = h->mb.cache.direct_ref[l][1];
        state[0].ref[1][l] = h->mb.cache.direct_ref[l][2];
        CP32( state[0].mv[0][l], h->mb.cache.direct_mv[l][1] );
        CP32( state[0].mv[1][l], h->mb.cache.direct_mv[l][2] );
    }
    nlme_b_state( &state[2], a->l0.me16x16.i_ref, a->l0.me16x16.mv, -1, NULL );
    nlme_b_state( &state[3], -1, NULL, a->l1.me16x16.i_ref, a->l1.me16x16.mv );
    nlme_b_state( &state[4], a->l0.bi16x16.i_ref, a->l0.bi16x16.mv, a->l1.bi16x16.i_ref, a->l1.bi16x16.mv );

    /* nothing to arbitrate unless another option is within reach of the winner */
    int reach = *p_cost + ((NLME_B_REACH_BITS * a->i_lambda2 + 128) >> 8);
    int n_reach = 0;
    for( int i = 0; i < 5; i++ )
        n_reach += cost[i] <= reach;
    if( n_reach < 2 )
        return 0;

    nlme_bdeps_t d;
    nlme_b_init( h, a, &d );
    if( !d.n )
        return 0;
    int64_t best = INT64_MAX;
    int best_i = -1, f_direct = -1;
    for( int i = 0; i < 5; i++ )
    {
        if( cost[i] > reach )
            continue;
        int f;
        if( i <= 1 )
        {
            if( f_direct < 0 )
                f_direct = nlme_b_future_cost( h, &d, &state[0] );
            f = f_direct;
        }
        else
            f = nlme_b_future_cost( h, &d, &state[i] );
        if( (int64_t)cost[i] + f < best )
        {
            best = (int64_t)cost[i] + f;
            best_i = i;
        }
    }
    if( best_i < 0 )
        return 0;
    *p_type = type[best_i];
    *p_cost = cost[best_i];
    return 1;
}
