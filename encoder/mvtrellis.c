/*****************************************************************************
 * mvtrellis.c: rate-distortion optimal motion estimation
 *****************************************************************************
 * Copyright (C) 2026 x264 project
 *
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
 *
 * This program is also available under a commercial proprietary license.
 * For more information, contact us at licensing@x264.com.
 *****************************************************************************/

/* MVs are coded relative to the MVs of their neighbours, so the choice of a MV affects the cost of the blocks that
 * follow. Normal motion estimation takes the MVs that were already coded into account, but not the ones yet to come.
 *
 * "Rate-distortion optimal motion estimation algorithm for video coding" (M. C. Chen and A. N. Willson, 1996) shows
 * that for 1-D DPCM the optimal choice for a row of blocks is a shortest path problem that can be solved with the
 * Viterbi algorithm, and that it's sufficient to consider few candidates per block: its own best MV, the ones of its
 * neighbours, and zero. This applies that to H.264:
 *
 * - MVs are predicted by the median of the left (A), top (B) and topright (C) neighbours. While a row is coded B and C
 *   are final, so A is the only unknown, and the trellis along the row is still 1-D. The same goes for the motion of
 *   P_SKIP and spatial direct, whose dependence on the neighbours matters even more than that of the MVDs.
 *
 * - The trellis is run backwards at the start of each row, using 16x16 blocks. It yields the cost of coding the
 *   remainder of the row as a function of the motion at the right edge of a mb. Similarly, there's a term for
 *   the effect on the row below, which uses the current one as B and C.
 *
 * - The forward pass is the regular mode decision. The above is added to all RD costs, so that it's taken into account
 *   for all partitions, references, prediction types, and even intra. Only the topright 4x4 block of a mb is
 *   used as A by its right neighbour, and only the bottomleft one is used as B and C by the row below.
 *
 * - In addition to the results of the regular motion search, the candidates of the trellis and the neighbours get
 *   considered for all partition shapes.
 *
 * The trellis can't see the effect on the frame as a whole. In a pan over a flat area, zero motion isn't much worse
 * than the right one for any single mb, and it's what skip and direct start out with if there are no neighbours, or none
 * that use the list. From there it gets inherited by one mb after the other, as none of them gains enough from putting it
 * right, until most of the frame stands still. So the motion that most of the frame has in common gets treated separately:
 * the lookahead finds out what it is and which mbs follow it (mvt_lookahead_pan), and if those inherit anything else, that
 * has an additional cost in the trellis (mvt_mb_cost). */

/* Costs are in units of 1/256 bit, as the lambda may differ between the mbs of a path. */
#define MVT_COST_MAX  (1<<28)
#define MVT_MAX_CANDS 32
#define MVT_MAX_REFS  2
#define MVT_POOL_SIZE 48
#define MVT_BEAM_SIZE 2 /* sets of motion per partition shape that get RD-checked */
#define MVT_BI_CANDS  3 /* candidates per list and partition that are paired up for bipred */
#define MVT_RD_THRESH (6*256)

/* Pans */
#define MVT_PAN_TEXTURE   12       /* min intra cost of the mbs whose MVs count. The lookahead gives plain ones 9. */
#define MVT_PAN_SHARE     25       /* percentage of the frame that has to clearly follow the pan */
#define MVT_PAN_SHARE_MAJ 15       /* same, if less than that clearly doesn't follow it */
#define MVT_PAN_TOLERANCE 3        /* qpel, for the first ref */
/* Evidence that a mb follows the pan, in 1/64 of the noise level */
#define MVT_PAN_MAX       24       /* Of a single mb. Its own MV can be better than the pan by as much just because of the noise. */
#define MVT_PAN_MIN       (-64)
#define MVT_PAN_CLEAR     16       /* The mb clearly follows the pan, or if negative, clearly doesn't. */
#define MVT_PAN_THRESH    24       /* accumulated evidence that it takes to have a cost */
/* Max costs. In B-frames, it has to exceed the cost of coding a mb that could be skipped, as otherwise every mb hands on
 * the wrong motion instead of correcting it. */
#define MVT_PAN_BITS_B    (32*256) /* B-frames: making the next mb inherit motion that doesn't follow the pan */
#define MVT_PAN_BITS_P    (8*256)  /* P-frames: corner of a mb that doesn't follow the pan */
#define MVT_STATIC_BITS   (18*256) /* static corner of a mb in the future ref of B-frames */

/* Weights of the cost of the remainder of the row and of the row below, in 1/256.
 * In P-frames the next mb is often partitioned or intra, which makes the prediction of its cost less reliable. */
static const uint16_t mvt_weight_row[2]   = { 128, 256 };
static const uint16_t mvt_weight_below[2] = {  64, 128 };

/* Motion of a block in one list. ref is -1 if the list is unused and -2 if the block is unavailable. */
typedef struct
{
    uint32_t mv;
    int ref;
} mvt_motion_t;

typedef struct
{
    mvt_motion_t m[2];
    int ref_idx[2]; /* position of the ref in x264_mvtrellis_t.refs */
    int i_dist;     /* distortion and residual */
    int i_ssd;      /* distortion if there's no residual */
    int i_bits;     /* mode and refs */
    int i_togo;     /* effect on later mbs, relative to the best candidate */
} mvt_cand_t;

typedef struct
{
    ALIGNED_64( pixel fenc[16*FENC_STRIDE] );
    int i_mb_x, i_mb_xy;
    int i_frame;
    int i_qp;
    int i_lambda, i_lambda2;
    int i_pan_bits;         /* B-frames: cost of inheriting motion that doesn't follow the pan */
    int i_pix_offset;
    int16_t mv_min[2], mv_max[2];

    mvt_motion_t top[2], topright[2];
    mvt_motion_t est[2];    /* best guess of the final motion */
    uint32_t me_mv[2][MVT_MAX_REFS];

    int i_cand;
    mvt_cand_t cand[MVT_MAX_CANDS];

    /* direct mode */
    int b_temporal;         /* temporal direct is available */
    int i_col_zero;         /* spatial: mask of the 8x8 blocks that are subject to colZeroFlag */
    mvt_motion_t direct[2]; /* temporal: motion of the topright block */
    int i_direct_dist, i_direct_ssd;

    /* previously calculated distortions and costs */
    struct
    {
        mvt_motion_t m[2];
        int i_dist, i_ssd;
    } dist_cache[64];
    struct
    {
        uint32_t mvp[2][MVT_MAX_REFS];
        mvt_motion_t skip[2];
        int i_flags; /* -1: unused */
        int i_cost;
    } cost_cache[8];
    unsigned int i_cost_cache;
} mvt_mb_t;

/* Unidirectional candidates for the partitions of the current mb. */
typedef struct
{
    ALIGNED_64( pixel pix[2][MVT_POOL_SIZE][16*16] );
    int i_mv[2];
    struct
    {
        mvt_motion_t m;
        int i_dist[4]; /* per 8x8 block */
    } mv[2][MVT_POOL_SIZE];
    uint8_t bi_done[MVT_POOL_SIZE][MVT_POOL_SIZE]; /* mask of the 8x8 blocks that bi_dist is valid for */
    int bi_dist[MVT_POOL_SIZE][MVT_POOL_SIZE][4];
    int b_direct;
    mvt_motion_t direct[4][2];
    int i_direct_dist[4];
} mvt_pool_t;

/* A set of motion for all partitions of a mb. */
typedef struct
{
    mvt_motion_t m[4][2];
    uint8_t type[4]; /* index into mvt_part_type */
    int i_cost;
} mvt_parts_t;

struct x264_mvtrellis_t
{
    int b_active;
    mvt_mb_t *row[2];       /* current row and the one below */
    int i_mb_x_start, i_mb_x_end;
    int i_below_end;        /* 0 if there's no row below in this slice */
    int i_below_slice;
    int i_ref[2];
    int refs[2][MVT_MAX_REFS];
    uint16_t *mvd_bits;
    mvt_pool_t *pool;

    int i_pan_frame;             /* the frame that the following belongs to */
    int16_t (*lowres_mvs[2])[2]; /* the lookahead's MVs for the first ref of each list, or NULL */
    int b_pan[2];
    struct
    {
        int16_t mv[2];
        int i_tolerance;
    } pan[2][X264_REF_MAX];      /* for each ref */
    /* costs of the top right and bottom left corner of the current mb */
    int i_pan_bits;              /* P-frames: if it doesn't follow the pan */
    int i_static_bits;           /* if it's static */

    int i_base_penalty;     /* -1: not calculated yet */
    int part_base[4];
    struct
    {
        int b_valid;
        mvt_motion_t a[2], b[2];
        int i_cost;
    } penalty_cache[4];
    unsigned int i_penalty_cache;
};

static const mvt_motion_t mvt_unavailable[2] = { { 0, -2 }, { 0, -2 } };

int x264_mvtrellis_new( x264_t *h )
{
    x264_mvtrellis_t *t;
    int i_mvd_max = 2*4*h->param.analyse.i_mv_range;
    CHECKED_MALLOCZERO( h->mvtrellis, sizeof(x264_mvtrellis_t) );
    t = h->mvtrellis;
    for( int i = 0; i < 2; i++ )
        CHECKED_MALLOCZERO( t->row[i], h->mb.i_mb_width * sizeof(mvt_mb_t) );
    CHECKED_MALLOC( t->pool, sizeof(mvt_pool_t) );
    CHECKED_MALLOC( t->mvd_bits, (i_mvd_max+1) * sizeof(uint16_t) );
    /* Large MVDs are less expensive than what the regular motion search assumes, which makes that prefer smooth motion.
     * Here that would be counted twice. */
    for( int i = 0; i <= i_mvd_max; i++ )
        t->mvd_bits[i] = (i ? log2f( i+1 ) * 1.2f + 1.718f : 0.718f) * 256 + .5f;
    return 0;
fail:
    return -1;
}

void x264_mvtrellis_delete( x264_t *h )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    if( !t )
        return;
    for( int i = 0; i < 2; i++ )
        x264_free( t->row[i] );
    x264_free( t->pool );
    x264_free( t->mvd_bits );
    x264_free( t );
    h->mvtrellis = NULL;
}

#if WORDS_BIGENDIAN
#define MVX(mv) ((int16_t)((mv)>>16))
#define MVY(mv) ((int16_t)(mv))
#else
#define MVX(mv) ((int16_t)(mv))
#define MVY(mv) ((int16_t)((mv)>>16))
#endif

static ALWAYS_INLINE int mvt_mvd_cost( x264_mvtrellis_t *t, uint32_t mv, uint32_t mvp )
{
    return t->mvd_bits[abs( MVX(mv) - MVX(mvp) )] + t->mvd_bits[abs( MVY(mv) - MVY(mvp) )];
}

static ALWAYS_INLINE int mvt_ref_cost( x264_t *h, int i_list, int i_ref )
{
    int i_num_ref = i_list ? h->sh.i_num_ref_idx_l1_active : h->sh.i_num_ref_idx_l0_active;
    return i_num_ref > 1 ? bs_size_te( X264_MIN( i_num_ref-1, 2 ), i_ref ) << 8 : 0;
}

/* Same as x264_mb_predict_mv_16x16. */
static ALWAYS_INLINE uint32_t mvt_predict_mv( int i_ref, const mvt_motion_t *a, const mvt_motion_t *b, const mvt_motion_t *c )
{
    int i_count = (a->ref == i_ref) + (b->ref == i_ref) + (c->ref == i_ref);
    if( i_count == 1 )
        return a->ref == i_ref ? a->mv : b->ref == i_ref ? b->mv : c->mv;
    if( !i_count && b->ref == -2 && c->ref == -2 && a->ref != -2 )
        return a->mv;
    return pack16to32_mask( x264_median( MVX(a->mv), MVX(b->mv), MVX(c->mv) ),
                            x264_median( MVY(a->mv), MVY(b->mv), MVY(c->mv) ) );
}

static ALWAYS_INLINE int mvt_motion_equal( const mvt_motion_t *a, const mvt_motion_t *b )
{
    return !((a[0].mv ^ b[0].mv) | (a[1].mv ^ b[1].mv) | (uint32_t)((a[0].ref ^ b[0].ref) | (a[1].ref ^ b[1].ref)));
}

/****************************************************************************
 * Distortion
 ****************************************************************************/
static void mvt_mc( x264_t *h, mvt_mb_t *mb, pixel *dst, int i_list, const mvt_motion_t *m, int i8, int i_size )
{
    x264_frame_t *fref = h->fref[i_list][m->ref];
    int i_stride = fref->i_stride[0];
    int i_offset = mb->i_pix_offset + 8*(i8&1) + 8*(i8>>1)*i_stride;
    pixel *src[4];
    for( int i = 0; i < 4; i++ )
        src[i] = fref->filtered[0][i] + i_offset;
    h->mc.mc_luma( dst, 16, src, i_stride,
                   x264_clip3( MVX(m->mv), mb->mv_min[0], mb->mv_max[0] ),
                   x264_clip3( MVY(m->mv), mb->mv_min[1], mb->mv_max[1] ), i_size, i_size,
                   h->sh.i_type == SLICE_TYPE_P ? h->sh.weight[m->ref] : x264_weight_none );
}

/* There are two ways to deal with a prediction error: code a residual, or don't.
 * The cost of the former is a fit to actual RD costs. */
static ALWAYS_INLINE int mvt_dist_cost( mvt_mb_t *mb, int i_satd, int i_ssd, int i_overhead, int *p_ssd )
{
    int64_t i_skip = ((int64_t)i_ssd << 16) / mb->i_lambda2;
    int64_t i_coded = (int64_t)i_satd * 102 / mb->i_lambda + i_overhead*256;
    if( p_ssd )
        *p_ssd = X264_MIN( i_skip, MVT_COST_MAX/16 );
    return X264_MIN3( i_skip, i_coded, MVT_COST_MAX/16 );
}

static void mvt_satd_ssd( x264_t *h, mvt_mb_t *mb, const mvt_motion_t *m, int i8, int i_size, int *p_satd, int *p_ssd )
{
    ALIGNED_ARRAY_64( pixel, pix,[2],[16*16] );
    int i_pixel = i_size == 16 ? PIXEL_16x16 : PIXEL_8x8;
    pixel *fenc = mb->fenc + 8*(i8&1) + 8*(i8>>1)*FENC_STRIDE;
    if( m[0].ref >= 0 && m[1].ref >= 0 )
    {
        mvt_mc( h, mb, pix[0], 0, &m[0], i8, i_size );
        mvt_mc( h, mb, pix[1], 1, &m[1], i8, i_size );
        h->mc.avg[i_pixel]( pix[0], 16, pix[0], 16, pix[1], 16, h->mb.bipred_weight[m[0].ref][m[1].ref] );
    }
    else
    {
        int i_list = m[0].ref < 0;
        mvt_mc( h, mb, pix[0], i_list, &m[i_list], i8, i_size );
    }
    *p_satd += h->pixf.satd[i_pixel]( fenc, FENC_STRIDE, pix[0], 16 );
    *p_ssd += h->pixf.ssd[i_pixel]( fenc, FENC_STRIDE, pix[0], 16 );
}

static void mvt_dist_16x16( x264_t *h, mvt_mb_t *mb, const mvt_motion_t *m, int *p_dist, int *p_ssd )
{
    uint32_t hash = (m[0].mv + m[0].ref) * 0x9E3779B1U ^ (m[1].mv + m[1].ref) * 0x85EBCA77U;
    int idx = hash >> 26;
    if( mb->dist_cache[idx].i_dist < 0 || !mvt_motion_equal( mb->dist_cache[idx].m, m ) )
    {
        int i_satd = 0, i_ssd = 0;
        mvt_satd_ssd( h, mb, m, 0, 16, &i_satd, &i_ssd );
        memcpy( mb->dist_cache[idx].m, m, 2*sizeof(mvt_motion_t) );
        mb->dist_cache[idx].i_dist = mvt_dist_cost( mb, i_satd, i_ssd, 30, &mb->dist_cache[idx].i_ssd );
    }
    *p_dist = mb->dist_cache[idx].i_dist;
    *p_ssd = mb->dist_cache[idx].i_ssd;
}

/****************************************************************************
 * Costs of a mb given the motion of its neighbours
 ****************************************************************************/

/* Get the motion of P_SKIP or spatial direct. Returns 0 if it isn't available. */
static int mvt_skip_motion( x264_t *h, mvt_mb_t *mb, const mvt_motion_t *a, const mvt_motion_t *b, const mvt_motion_t *c, mvt_motion_t *skip )
{
    if( h->sh.i_type == SLICE_TYPE_P )
    {
        skip[0].ref = 0;
        skip[1].ref = -1;
        skip[1].mv = 0;
        if( a->ref == -2 || b->ref == -2 || !((uint32_t)a->ref | a->mv) || !((uint32_t)b->ref | b->mv) )
            skip[0].mv = 0;
        else
            skip[0].mv = mvt_predict_mv( 0, a, b, c );
    }
    else
    {
        if( !h->sh.b_direct_spatial_mv_pred || h->param.analyse.i_direct_mv_pred == X264_DIRECT_PRED_NONE )
            return 0;
        for( int l = 0; l < 2; l++ )
        {
            int i_ref = (int)X264_MIN3( (unsigned)a[l].ref, (unsigned)b[l].ref, (unsigned)c[l].ref );
            skip[l].ref = X264_MAX( i_ref, -1 );
            skip[l].mv = i_ref < 0 ? 0 : mvt_predict_mv( i_ref, &a[l], &b[l], &c[l] );
        }
        if( skip[0].ref < 0 && skip[1].ref < 0 )
            skip[0].ref = skip[1].ref = 0;
        else if( mb->i_col_zero == 0xf )
            for( int l = 0; l < 2; l++ )
                if( !skip[l].ref )
                    skip[l].mv = 0;
    }
    if( h->i_thread_frames > 1 )
        for( int l = 0; l < 2; l++ )
            if( skip[l].ref >= 0 && MVY(skip[l].mv) > mb->mv_max[1] )
                return 0;
    return 1;
}

/* Does colZeroFlag apply to only some of the 8x8 blocks? */
static ALWAYS_INLINE int mvt_skip_is_split( mvt_mb_t *mb, const mvt_motion_t *skip )
{
    return mb->i_col_zero && mb->i_col_zero != 0xf && (skip[0].mv | skip[1].mv) && (!skip[0].ref || !skip[1].ref);
}

/* Changes skip to the motion of the topright block. */
static void mvt_dist_skip( x264_t *h, mvt_mb_t *mb, mvt_motion_t *skip, int *p_dist, int *p_ssd )
{
    if( !mvt_skip_is_split( mb, skip ) )
    {
        mvt_dist_16x16( h, mb, skip, p_dist, p_ssd );
        return;
    }

    mvt_motion_t zero[2] = { skip[0], skip[1] };
    int i_satd = 0, i_ssd = 0;
    for( int l = 0; l < 2; l++ )
        if( !zero[l].ref )
            zero[l].mv = 0;
    for( int i8 = 0; i8 < 4; i8++ )
        mvt_satd_ssd( h, mb, mb->i_col_zero & (1<<i8) ? zero : skip, i8, 8, &i_satd, &i_ssd );
    *p_dist = mvt_dist_cost( mb, i_satd, i_ssd, 30, p_ssd );
    if( mb->i_col_zero & 2 )
        memcpy( skip, zero, sizeof(zero) );
}

/* Cost of P_SKIP, or the better one of B_SKIP and B_DIRECT. */
static ALWAYS_INLINE int mvt_skip_cost( x264_t *h, int i_dist, int i_ssd )
{
    if( h->sh.i_type == SLICE_TYPE_P )
        return i_ssd + 2*256;
    return X264_MIN( i_ssd, i_dist + 3*256 );
}

static int mvt_togo( x264_t *h, mvt_mb_t *mb, const mvt_motion_t *m );

/* Does the motion differ from the pan in any of the lists that it uses? */
static int mvt_leaves_pan( x264_mvtrellis_t *t, const mvt_motion_t *m )
{
    for( int l = 0; l < 2; l++ )
        if( t->b_pan[l] && m[l].ref >= 0 )
        {
            int16_t *pan = t->pan[l][m[l].ref].mv;
            int i_tolerance = t->pan[l][m[l].ref].i_tolerance;
            if( abs( MVX(m[l].mv) - pan[0] ) > i_tolerance || abs( MVY(m[l].mv) - pan[1] ) > i_tolerance )
                return 1;
        }
    return 0;
}

/* Cost of the best way to code a mb given its neighbours.
 * b_togo: include the effect on later mbs
 * b_new_skip: consider skip even if its motion isn't one of the candidates */
static int mvt_mb_cost( x264_t *h, mvt_mb_t *mb, const mvt_motion_t *a, const mvt_motion_t *b, const mvt_motion_t *c, int b_togo, int b_new_skip )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    int i_lists = 1 + (h->sh.i_type == SLICE_TYPE_B);
    int i_flags = b_togo + 2*b_new_skip;
    uint32_t mvp[2][MVT_MAX_REFS] = {{0}};
    mvt_motion_t skip[2];

    for( int l = 0; l < i_lists; l++ )
        for( int i = 0; i < t->i_ref[l]; i++ )
            mvp[l][i] = mvt_predict_mv( t->refs[l][i], &a[l], &b[l], &c[l] );
    int b_skip = mvt_skip_motion( h, mb, a, b, c, skip );
    if( !b_skip )
        memcpy( skip, mvt_unavailable, sizeof(skip) );

    /* Different neighbours often lead to the same prediction. */
    for( int i = 0; i < 8; i++ )
        if( mb->cost_cache[i].i_flags == i_flags && mvt_motion_equal( mb->cost_cache[i].skip, skip )
            && !memcmp( mb->cost_cache[i].mvp, mvp, sizeof(mvp) ) )
            return mb->cost_cache[i].i_cost;
    int idx = mb->i_cost_cache++ & 7;
    mb->cost_cache[idx].i_flags = i_flags;
    memcpy( mb->cost_cache[idx].mvp, mvp, sizeof(mvp) );
    memcpy( mb->cost_cache[idx].skip, skip, sizeof(skip) );

    /* In B-frames, the motion that a mb inherits is likely to be handed on to the rest of the frame. It doesn't take much to
     * spoil it: a single static neighbour is sufficient if the other ones don't use the list. */
    int i_pan_bits = mb->i_pan_bits && mvt_leaves_pan( t, skip ) ? mb->i_pan_bits : 0;
    int i_best = MVT_COST_MAX;
    int b_match_skip = b_skip && !mvt_skip_is_split( mb, skip );
    for( int i = 0; i < mb->i_cand; i++ )
    {
        mvt_cand_t *cand = &mb->cand[i];
        int i_cost = cand->i_dist + cand->i_bits;
        for( int l = 0; l < i_lists; l++ )
            if( cand->m[l].ref >= 0 )
                i_cost += mvt_mvd_cost( t, cand->m[l].mv, mvp[l][cand->ref_idx[l]] );
        if( b_match_skip && mvt_motion_equal( cand->m, skip ) )
        {
            i_cost = X264_MIN( i_cost, mvt_skip_cost( h, cand->i_dist, cand->i_ssd ) );
            b_match_skip = b_skip = 0;
        }
        i_best = X264_MIN( i_best, i_cost + (b_togo ? cand->i_togo : 0) );
    }
    if( b_skip && b_new_skip )
    {
        int i_dist, i_ssd;
        mvt_dist_skip( h, mb, skip, &i_dist, &i_ssd );
        int i_cost = mvt_skip_cost( h, i_dist, i_ssd );
        if( b_togo && i_cost < i_best )
            i_cost += mvt_togo( h, mb, skip );
        i_best = X264_MIN( i_best, i_cost );
    }
    if( mb->b_temporal )
        i_best = X264_MIN( i_best, mvt_skip_cost( h, mb->i_direct_dist, mb->i_direct_ssd ) );

    i_best += i_pan_bits;
    mb->cost_cache[idx].i_cost = i_best;
    return i_best;
}

/* Effect of motion that isn't one of the candidates on the remainder of the row. */
static int mvt_togo( x264_t *h, mvt_mb_t *mb, const mvt_motion_t *m )
{
    mvt_mb_t *next = mb+1;
    if( mb->i_mb_x+1 >= h->mvtrellis->i_mb_x_end )
        return 0;
    for( int i = 0; i < mb->i_cand; i++ )
        if( !mb->cand[i].i_togo )
        {
            int i_cost = mvt_mb_cost( h, next, m, next->top, next->topright, 1, 0 )
                       - mvt_mb_cost( h, next, mb->cand[i].m, next->top, next->topright, 1, 0 );
            return X264_MAX( i_cost, 0 );
        }
    return 0;
}

/* Effect of the motion at the top right of a mb on the remainder of the row. */
static int mvt_cost_row( x264_t *h, int i_mb_x, const mvt_motion_t *m )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    mvt_mb_t *next = &t->row[0][i_mb_x+1];
    if( i_mb_x+1 >= t->i_mb_x_end )
        return 0;
    return (int64_t)mvt_mb_cost( h, next, m, next->top, next->topright, 1, 1 ) * mvt_weight_row[h->sh.i_type == SLICE_TYPE_B] >> 8;
}

/* Effect of the motion at the bottom left of a mb on the two mbs of the row below that use it as B and C. */
static int mvt_cost_below( x264_t *h, int i_mb_x, const mvt_motion_t *m )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    mvt_mb_t *cur = &t->row[0][i_mb_x], *below = &t->row[1][i_mb_x];
    int i_cost = 0;
    if( i_mb_x < t->i_below_end )
        i_cost += mvt_mb_cost( h, below, i_mb_x > 0 ? below[-1].est : mvt_unavailable, m,
                               i_mb_x+1 < h->mb.i_mb_width ? cur[1].est : i_mb_x > 0 ? cur[-1].est : mvt_unavailable, 0, 1 );
    if( i_mb_x > 0 && i_mb_x-1 < t->i_below_end )
        i_cost += mvt_mb_cost( h, below-1, i_mb_x > 1 ? below[-2].est : mvt_unavailable, cur[-1].est, m, 0, 1 );
    return (int64_t)i_cost * mvt_weight_below[h->sh.i_type == SLICE_TYPE_B] >> 8;
}

/****************************************************************************
 * Pans
 ****************************************************************************/

/* How well does a MV predict a mb? At half resolution, and from the source of the ref. */
static int mvt_lowres_satd( x264_t *h, x264_frame_t *fenc, x264_frame_t *fref, int i_offset, int i_mvx, int i_mvy )
{
    ALIGNED_ARRAY_16( pixel, pix,[8*8] );
    pixel *src[4];
    intptr_t i_stride = 8;
    for( int i = 0; i < 4; i++ )
        src[i] = fref->lowres[i] + i_offset;
    pixel *pred = h->mc.get_ref( pix, &i_stride, src, fref->i_stride_lowres, i_mvx, i_mvy, 8, 8, x264_weight_none );
    return h->pixf.satd[PIXEL_8x8]( fenc->lowres[0] + i_offset, fenc->i_stride_lowres, pred, i_stride ) >> (BIT_DEPTH-8);
}

/* Does the pan point to something inside of the picture, but for a quarter of a mb? If not, the mb is new. */
static int mvt_pan_is_inside( x264_t *h, int i_mb_x, int i_mb_y, int i_mvx, int i_mvy )
{
    int x = 64*i_mb_x + i_mvx, y = 64*i_mb_y + i_mvy;
    return x >= -16 && x <= 64*(h->mb.i_mb_width-1) + 16 && y >= -16 && y <= 64*(h->mb.i_mb_height-1) + 16;
}

/* Find the motion that most of the frame has in common, and which mbs follow it. This is part of the lookahead, as it
 * needs the source of the refs.
 *
 * The MV is the most frequent one of a sample of the lookahead's MVs. Not everything has to follow it: there may be
 * something in front that doesn't move on the screen, e.g. a border, or a person that the camera follows, or something
 * with motion of its own. So compare how well the pan, zero motion, and the own MV of each mb predict it. If there's a
 * pan in both lists, the first one is sufficient for that.
 *
 * In flat areas they are all the same. What matters there is which mbs inherit the motion, so accumulate the evidence
 * backwards from them. */
static void mvt_lookahead_pan( x264_t *h, x264_frame_t **frames, int p0, int p1, int b )
{
    x264_frame_t *fenc = frames[b];
    int i_width = h->mb.i_mb_width, i_height = h->mb.i_mb_height;
    int i_mbs = h->mb.i_mb_count;
    int b_pan = 0;

    for( int l = 0; l < 2; l++ )
    {
        int i_dist = l ? p1 - b : b - p0;
        fenc->i_pan_dist[l] = 0;
        if( !i_dist )
            continue;

        x264_frame_t *fref = frames[l ? p1 : p0];
        int16_t (*mvs)[2] = fenc->lowres_mvs[l][i_dist-1];
        int16_t *pan = NULL;
        int i_best = 0;
        for( int i = 0; i < 64; i++ )
        {
            int16_t *mv = mvs[(2*(i&7)+1)*i_width/16 + (2*(i>>3)+1)*i_height/16*i_width];
            int i_count = 0;
            /* Zero motion has to be clearly different. */
            if( X264_MAX( abs( mv[0] ), abs( mv[1] ) ) < 2 )
                continue;
            /* The MVs of plain mbs are only copied from the ones below. */
            for( int j = 0; j < i_mbs; j++ )
                i_count += fenc->i_intra_cost[j] >= MVT_PAN_TEXTURE &&
                           abs( mvs[j][0] - mv[0] ) <= 1 && abs( mvs[j][1] - mv[1] ) <= 1;
            if( i_count > i_best )
            {
                i_best = i_count;
                pan = mv;
            }
        }
        if( !pan )
            continue;

        int i_follows = 0, i_against = 0, i_num = 0;
        int sum[2] = {0};
        for( int y = 0; y < i_height; y++ )
            for( int x = 0; x < i_width; x++ )
            {
                int i_mb_xy = x + y*i_width;
                int i_evidence = 0;
                /* If the pan points out of the picture there's nothing to compare. */
                if( mvt_pan_is_inside( h, x, y, 2*pan[0], 2*pan[1] ) )
                {
                    int16_t *own = mvs[i_mb_xy];
                    int b_near = abs( own[0] - pan[0] ) <= 1 && abs( own[1] - pan[1] ) <= 1;
                    int i_offset = 8*(x + y*fenc->i_stride_lowres);
                    int i_pan = mvt_lowres_satd( h, fenc, fref, i_offset, pan[0], pan[1] );
                    int i_zero = mvt_lowres_satd( h, fenc, fref, i_offset, 0, 0 );
                    int i_own = b_near ? i_pan : mvt_lowres_satd( h, fenc, fref, i_offset, own[0], own[1] );
                    /* The worse the pan predicts a mb, the more the others have to differ from it to mean something. */
                    int i_noise = i_pan + 32;
                    i_evidence = X264_MIN( 64*(i_zero - i_pan) / i_noise, 64*(i_own - i_pan) / i_noise + MVT_PAN_MAX );
                    i_evidence = x264_clip3( i_evidence, MVT_PAN_MIN, MVT_PAN_MAX );
                    i_follows += i_evidence >= MVT_PAN_CLEAR;
                    i_against += i_evidence <= -MVT_PAN_CLEAR;
                    if( b_near && i_evidence > 0 )
                    {
                        sum[0] += own[0] - pan[0];
                        sum[1] += own[1] - pan[1];
                        i_num++;
                    }
                }
                if( !b_pan )
                    fenc->pan_evidence[i_mb_xy] = i_evidence;
            }
        if( i_follows*100 < i_mbs*(i_follows >= i_against ? MVT_PAN_SHARE_MAJ : MVT_PAN_SHARE) )
            continue;

        /* The mean of all MVs is more precise than any single one. */
        for( int i = 0; i < 2; i++ )
            fenc->pan_mv[l][i] = 512*pan[i] + (i_num ? 512*sum[i] / i_num : 0);
        fenc->i_pan_dist[l] = i_dist;
        b_pan = 1;
    }

    if( b_pan )
        for( int y = i_height-1; y >= 0; y-- )
            for( int x = i_width-1; x >= 0; x-- )
            {
                int8_t *cur = &fenc->pan_evidence_sum[x + y*i_width];
                int b_right = x < i_width-1, b_below = y < i_height-1;
                int i_next = ((b_right ? cur[1] : 0) + (b_below ? cur[i_width] : 0)) >> (b_right && b_below);
                *cur = x264_clip3( fenc->pan_evidence[x + y*i_width] + i_next, -INT8_MAX, INT8_MAX );
            }
    x264_emms();
}

/* In slow pans, the motion over short distances can't be told from noise. But it follows from the motion over the longer
 * distance to the other ref, and the one between both refs. Without this, B-frames next to a ref would stand still. */
static void mvt_lookahead_slow_pan( x264_frame_t **frames, int bframes )
{
    /* A BREF is needed by the ones before it. */
    for( int b = bframes; b > 0; b-- )
    {
        x264_frame_t *fenc = frames[b];
        int l = !!fenc->i_pan_dist[0]; /* the list that might be missing */
        int p0 = b-1, p1 = b+1;
        if( !fenc->i_pan_dist[!l] || fenc->i_pan_dist[l] )
            continue;
        while( p0 && frames[p0]->i_type != X264_TYPE_BREF )
            p0--;
        while( frames[p1]->i_type == X264_TYPE_B || (fenc->i_type == X264_TYPE_BREF && p1 <= bframes) )
            p1++;

        /* One of the refs refers to the other one. */
        int b_forward = frames[p1]->i_pan_dist[0] == p1 - p0;
        if( !b_forward && frames[p0]->i_pan_dist[1] != p1 - p0 )
            continue;
        for( int i = 0; i < 2; i++ )
        {
            int i_motion = b_forward ? -frames[p1]->pan_mv[0][i] : frames[p0]->pan_mv[1][i];
            fenc->pan_mv[l][i] = fenc->pan_mv[!l][i] + (l ? i_motion : -i_motion);
        }
        fenc->i_pan_dist[l] = l ? p1 - b : b - p0;
    }
}

/* Get the results of the lookahead for the refs of the current frame. */
static void mvt_init_pan( x264_t *h )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    if( t->i_pan_frame == h->fenc->i_frame )
        return;
    t->i_pan_frame = h->fenc->i_frame;
    for( int l = 0; l < 2; l++ )
    {
        t->lowres_mvs[l] = NULL;
        t->b_pan[l] = 0;
        if( !h->i_ref[l] )
            continue;
        int i_dist = abs( h->fref[l][0]->i_frame - h->fenc->i_frame );
        if( i_dist <= h->param.i_bframe+1 && h->fenc->lowres_mvs[l][i_dist-1][0][0] != 0x7fff )
            t->lowres_mvs[l] = h->fenc->lowres_mvs[l][i_dist-1];
        if( h->fenc->i_pan_dist[l] != i_dist )
            continue;

        int i_tolerance = 0;
        for( int i = 0; i < h->i_ref[l]; i++ )
        {
            int64_t i_scale = 256*abs( h->fref[l][i]->i_frame - h->fenc->i_frame ) / i_dist;
            int16_t *mv = t->pan[l][i].mv;
            for( int j = 0; j < 2; j++ )
                mv[j] = x264_clip3( (h->fenc->pan_mv[l][j]*i_scale + 32768) >> 16, INT16_MIN, INT16_MAX );
            /* Zero motion has to be out of tolerance. */
            if( !i )
                i_tolerance = X264_MIN( MVT_PAN_TOLERANCE, X264_MAX( abs( mv[0] ), abs( mv[1] ) ) - 1 );
            /* The error of the MV is scaled as well. */
            t->pan[l][i].i_tolerance = i_tolerance*i_scale >> 8;
        }
        t->b_pan[l] = i_tolerance > 0;
    }
}

/* Cost of not following the pan, depending on the evidence for the mb and the ones that inherit its motion. */
static int mvt_pan_bits( x264_t *h, int i_mb_xy, int i_max )
{
    return x264_clip3( (h->fenc->pan_evidence_sum[i_mb_xy] - MVT_PAN_THRESH)*128, 0, i_max );
}

/* Costs of the motion of the top right or bottom left block of the current mb as such. For its effect on what the next
 * mbs inherit see mvt_mb_cost.
 * - In P-frames, small gains from motion that doesn't follow the pan don't last, since later frames refer to it.
 * - In the future ref of B-frames, static blocks force zero motion on their direct blocks (colZeroFlag). */
static int mvt_pan_penalty( x264_mvtrellis_t *t, const mvt_motion_t *m )
{
    int l = m[0].ref < 0;
    int i_cost = 0;
    if( t->i_static_bits && !m[l].ref && abs( MVX(m[l].mv) ) <= 1 && abs( MVY(m[l].mv) ) <= 1 )
        i_cost += t->i_static_bits;
    if( t->i_pan_bits && (m[0].ref < 0 || mvt_leaves_pan( t, m )) )
        i_cost += t->i_pan_bits;
    return i_cost;
}

/****************************************************************************
 * Trellis
 ****************************************************************************/

/* Motion of the bottom left or bottom right block of a mb that is already coded. */
static void mvt_coded_motion( x264_t *h, int i_mb_x, int i_mb_y, int b_right, mvt_motion_t *m )
{
    int i_mb_xy = i_mb_x + i_mb_y * h->mb.i_mb_stride;
    memcpy( m, mvt_unavailable, 2*sizeof(mvt_motion_t) );
    if( i_mb_x < 0 || i_mb_x >= h->mb.i_mb_width || i_mb_xy < h->sh.i_first_mb )
        return;
    m[1].ref = -1;
    for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
    {
        m[l].ref = h->mb.ref[l][2*i_mb_x + b_right + (2*i_mb_y+1)*h->mb.i_b8_stride];
        m[l].mv = M32( h->mb.mv[l][4*i_mb_x + 3*b_right + (4*i_mb_y+3)*h->mb.i_b4_stride] );
    }
}

static void mvt_init_direct( x264_t *h, mvt_mb_t *mb, int i_mb_y )
{
    x264_frame_t *col = h->fref[1][0];
    int b_intra = IS_INTRA( col->mb_type[mb->i_mb_xy] );
    int i_satd = 0, i_ssd = 0;
    if( h->param.analyse.i_direct_mv_pred == X264_DIRECT_PRED_NONE || (h->sh.b_direct_spatial_mv_pred && b_intra) )
        return;
    for( int i8 = 0; i8 < 4; i8++ )
    {
        int x8 = i8&1, y8 = i8>>1;
        int o8 = 2*mb->i_mb_x + x8 + (2*i_mb_y + y8)*h->mb.i_b8_stride;
        int o4 = 4*mb->i_mb_x + 3*x8 + (4*i_mb_y + 3*y8)*h->mb.i_b4_stride;
        if( h->sh.b_direct_spatial_mv_pred )
        {
            int i_list = col->ref[0][o8] < 0;
            if( !col->ref[i_list][o8] && abs( col->mv[i_list][o4][0] ) <= 1 && abs( col->mv[i_list][o4][1] ) <= 1 )
                mb->i_col_zero |= 1<<i8;
            continue;
        }

        mvt_motion_t m[2] = {{0}};
        if( !b_intra )
        {
            int16_t *mv_col = col->mv[0][o4];
            m[0].ref = map_col_to_list0( col->ref[0][o8] );
            if( m[0].ref < 0 )
                return;
            int i_scale = h->mb.dist_scale_factor[m[0].ref][0];
            int l0x = (i_scale * mv_col[0] + 128) >> 8;
            int l0y = (i_scale * mv_col[1] + 128) >> 8;
            if( h->i_thread_frames > 1 && (l0y > mb->mv_max[1] || l0y - mv_col[1] > mb->mv_max[1]) )
                return;
            m[0].mv = pack16to32_mask( l0x, l0y );
            m[1].mv = pack16to32_mask( l0x - mv_col[0], l0y - mv_col[1] );
        }
        mvt_satd_ssd( h, mb, m, i8, 8, &i_satd, &i_ssd );
        if( i8 == 1 )
            memcpy( mb->direct, m, sizeof(m) );
    }
    if( !h->sh.b_direct_spatial_mv_pred )
    {
        mb->b_temporal = 1;
        mb->i_direct_dist = mvt_dist_cost( mb, i_satd, i_ssd, 30, &mb->i_direct_ssd );
    }
}

static void mvt_init_mb( x264_t *h, mvt_mb_t *mb, int i_mb_x, int i_mb_y, int i_qp, int i_mvy_max )
{
    int i_stride = h->fenc->i_stride[0];
    int i_fmv_range = 4 * h->param.analyse.i_mv_range;
    mb->i_mb_x = i_mb_x;
    mb->i_mb_xy = i_mb_x + i_mb_y * h->mb.i_mb_stride;
    mb->i_frame = h->fenc->i_frame;
    mb->i_qp = i_qp;
    mb->i_lambda = x264_lambda_tab[lambda_qp( h, i_qp, mb->i_mb_xy )];
    mb->i_lambda2 = offset_lambda2( x264_lambda2_tab, i_qp, lambda_offset( h, mb->i_mb_xy ) );
    mb->i_pix_offset = 16*(i_mb_x + i_mb_y*i_stride);
    h->mc.copy[PIXEL_16x16]( mb->fenc, FENC_STRIDE, h->fenc->plane[0] + mb->i_pix_offset, i_stride, 16 );

    mb->mv_min[0] = X264_MAX( 4*(-16*i_mb_x - 24), -i_fmv_range );
    mb->mv_max[0] = X264_MIN( 4*(16*(h->mb.i_mb_width - i_mb_x - 1) + 24), i_fmv_range-1 );
    mb->mv_min[1] = X264_MAX( 4*(-16*i_mb_y - 24), -i_fmv_range );
    mb->mv_max[1] = i_mvy_max;

    for( int i = 0; i < 64; i++ )
        mb->dist_cache[i].i_dist = -1;
    mb->b_temporal = 0;
    mb->i_col_zero = 0;
    if( h->sh.i_type == SLICE_TYPE_B )
        mvt_init_direct( h, mb, i_mb_y );
}

/* 16x16 motion search */
static void mvt_search_mb( x264_t *h, mvt_mb_t *mb, const mvt_motion_t *a )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    int i_lists = 1 + (h->sh.i_type == SLICE_TYPE_B);
    mvt_motion_t best[2] = { { 0, -1 }, { 0, -1 } };
    ALIGNED_ARRAY_8( int16_t, mvc,[8],[2] );
    x264_me_t m;

    m.i_pixel = PIXEL_16x16;
    m.p_cost_mv = h->cost_mv[cost_table_qp( h, lambda_qp( h, mb->i_qp, mb->i_mb_xy ) )];
    m.i_ref_cost = 0;
    m.i_stride[0] = h->fenc->i_stride[0];
    m.p_fenc[0] = mb->fenc;

    for( int i = 0; i < 2; i++ )
    {
        h->mb.mv_min_spel[i] = mb->mv_min[i];
        h->mb.mv_max_spel[i] = mb->mv_max[i];
        h->mb.mv_limit_fpel[0][i] = (mb->mv_min[i]>>2) + 6;
        h->mb.mv_limit_fpel[1][i] = (mb->mv_max[i]>>2) - 6;
    }

    for( int l = 0; l < i_lists; l++ )
    {
        int i_best = COST_MAX;
        for( int i = 0; i < t->i_ref[l]; i++ )
        {
            int i_ref = t->refs[l][i];
            int i_mvc = 0;
            x264_frame_t *fref = h->fref[l][i_ref];
            for( int j = 0; j < 4; j++ )
                m.p_fref[j] = fref->filtered[0][j] + mb->i_pix_offset;
            m.p_fref_w = m.p_fref[0];
            m.weight = x264_weight_none;
            if( h->sh.i_type == SLICE_TYPE_P )
            {
                m.weight = h->sh.weight[i_ref];
                if( m.weight[0].weightfn )
                    m.p_fref_w = &h->fenc->weighted[i_ref][mb->i_pix_offset];
            }
            m.i_ref = i_ref;
            M32( m.mvp ) = mvt_predict_mv( i_ref, &a[l], &mb->top[l], &mb->topright[l] );

#define ADD_MVC( cond, val )\
            if( cond )\
            {\
                M32( mvc[i_mvc] ) = val;\
                i_mvc++;\
            }
            ADD_MVC( a[l].ref != -2, mb[-1].me_mv[l][i] );
            ADD_MVC( mb->top[l].ref == i_ref, mb->top[l].mv );
            ADD_MVC( mb->topright[l].ref == i_ref, mb->topright[l].mv );
            ADD_MVC( i, mb->me_mv[l][0] );
            if( !i_ref && t->lowres_mvs[l] )
            {
                int16_t (*lowres_mv)[2] = &t->lowres_mvs[l][mb->i_mb_xy];
                ADD_MVC( 1, (M32( lowres_mv[0] )*2)&0xfffeffff );
                ADD_MVC( mb->i_mb_x < h->mb.i_mb_width-1, (M32( lowres_mv[1] )*2)&0xfffeffff );
            }
#undef ADD_MVC
            if( h->fref[0][0]->i_ref[0] > 0 )
            {
                x264_frame_t *l0 = h->fref[0][0];
                int i_scale = (h->fdec->i_poc + h->fdec->i_delta_poc[0] - fref->i_poc - l0->i_delta_poc[0]) * l0->inv_ref_poc[0];
                for( int j = 0; j < 2; j++ )
                    mvc[i_mvc][j] = x264_clip3( (l0->mv16x16[mb->i_mb_xy][j]*i_scale + 128) >> 8, INT16_MIN, INT16_MAX );
                i_mvc++;
            }

            x264_me_search( h, &m, mvc, i_mvc );
            mb->me_mv[l][i] = M32( m.mv );
            m.cost += mb->i_lambda * mvt_ref_cost( h, l, i_ref ) >> 8;
            if( m.cost < i_best )
            {
                i_best = m.cost;
                best[l].ref = i_ref;
                best[l].mv = mb->me_mv[l][i];
            }
        }
    }

    memcpy( mb->est, best, sizeof(best) );
    if( h->sh.i_type == SLICE_TYPE_B )
    {
        /* Choose between L0, L1 and BI. */
        int i_best = MVT_COST_MAX;
        for( int i_mask = 1; i_mask <= 3; i_mask++ )
        {
            mvt_motion_t cur[2] = { { 0, -1 }, { 0, -1 } };
            int i_cost, i_ssd;
            for( int l = 0; l < 2; l++ )
                if( i_mask & (1<<l) )
                    cur[l] = best[l];
            mvt_dist_16x16( h, mb, cur, &i_cost, &i_ssd );
            i_cost += i_mask == 3 ? 5*256 : 3*256;
            for( int l = 0; l < 2; l++ )
                if( cur[l].ref >= 0 )
                    i_cost += mvt_mvd_cost( t, cur[l].mv, mvt_predict_mv( cur[l].ref, &a[l], &mb->top[l], &mb->topright[l] ) );
            if( i_cost < i_best )
            {
                i_best = i_cost;
                memcpy( mb->est, cur, sizeof(cur) );
            }
        }
    }
}

static void mvt_add_cand( x264_t *h, mvt_mb_t *mb, const mvt_motion_t *m )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    mvt_cand_t *cand = &mb->cand[mb->i_cand];
    if( mb->i_cand == MVT_MAX_CANDS )
        return;
    for( int i = 0; i < mb->i_cand; i++ )
        if( mvt_motion_equal( mb->cand[i].m, m ) )
            return;
    cand->i_bits = h->sh.i_type == SLICE_TYPE_P ? 0 : m[0].ref >= 0 && m[1].ref >= 0 ? 5*256 : 3*256;
    for( int l = 0; l < 2; l++ )
        if( m[l].ref >= 0 )
        {
            int i = 0;
            while( i < t->i_ref[l] && t->refs[l][i] != m[l].ref )
                i++;
            if( i == t->i_ref[l] || MVX(m[l].mv) < mb->mv_min[0] || MVX(m[l].mv) > mb->mv_max[0]
                                 || MVY(m[l].mv) < mb->mv_min[1] || MVY(m[l].mv) > mb->mv_max[1] )
                return;
            cand->ref_idx[l] = i;
            cand->i_bits += mvt_ref_cost( h, l, m[l].ref );
        }
    memcpy( cand->m, m, sizeof(cand->m) );
    cand->i_togo = 0;
    mvt_dist_16x16( h, mb, m, &cand->i_dist, &cand->i_ssd );
    mb->i_cand++;
}

static int mvt_cmp_cand( const void *a, const void *b )
{
    const mvt_cand_t *x = a, *y = b;
    int i_diff = (x->i_dist + x->i_bits) - (y->i_dist + y->i_bits);
    /* The order mustn't depend on the implementation of qsort. */
    for( int l = 0; l < 2 && !i_diff; l++ )
        i_diff = x->m[l].ref != y->m[l].ref ? x->m[l].ref - y->m[l].ref : (x->m[l].mv > y->m[l].mv) - (x->m[l].mv < y->m[l].mv);
    return i_diff;
}

/* The states of the trellis: the results of the search of the mb itself and its neighbours, and zero. */
static void mvt_init_cands( x264_t *h, mvt_mb_t *mb, int b_left, int b_right )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    mvt_motion_t uni[2][6];
    int i_uni[2] = {0};

    for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
    {
        mb->i_cand = 0;
        for( int i = 0; i < t->i_ref[l]; i++ )
        {
            mvt_motion_t m[2] = { { 0, -1 }, { 0, -1 } };
            m[l].ref = t->refs[l][i];
#define ADD_CAND( cond, val )\
            if( cond )\
            {\
                m[l].mv = val;\
                mvt_add_cand( h, mb, m );\
            }
            ADD_CAND( 1, mb->me_mv[l][i] );
            ADD_CAND( b_left, mb[-1].me_mv[l][i] );
            ADD_CAND( b_right, mb[1].me_mv[l][i] );
            ADD_CAND( mb->top[l].ref == m[l].ref, mb->top[l].mv );
            ADD_CAND( mb->topright[l].ref == m[l].ref, mb->topright[l].mv );
            ADD_CAND( 1, 0 );
            ADD_CAND( t->b_pan[l] && !m[l].ref, M32( t->pan[l][0].mv ) );
#undef ADD_CAND
        }
        if( h->sh.i_type == SLICE_TYPE_B )
        {
            qsort( mb->cand, mb->i_cand, sizeof(mvt_cand_t), mvt_cmp_cand );
            i_uni[l] = X264_MIN( mb->i_cand, 6 );
            for( int i = 0; i < i_uni[l]; i++ )
                uni[l][i] = mb->cand[i].m[l];
        }
    }

    if( h->sh.i_type == SLICE_TYPE_B )
    {
        static const mvt_motion_t zero[2] = {{0}};
        mb->i_cand = 0;
        for( int l = 0; l < 2; l++ )
            for( int i = 0; i < i_uni[l]; i++ )
            {
                mvt_motion_t m[2] = { { 0, -1 }, { 0, -1 } };
                m[l] = uni[l][i];
                mvt_add_cand( h, mb, m );
            }
        for( int i = 0; i < X264_MIN( i_uni[0], MVT_BI_CANDS ); i++ )
            for( int j = 0; j < X264_MIN( i_uni[1], MVT_BI_CANDS ); j++ )
            {
                mvt_motion_t m[2] = { uni[0][i], uni[1][j] };
                mvt_add_cand( h, mb, m );
            }
        mvt_add_cand( h, mb, zero );
        if( b_left && mb[-1].est[0].ref >= 0 && mb[-1].est[1].ref >= 0 )
            mvt_add_cand( h, mb, mb[-1].est );
        if( mb->top[0].ref >= 0 && mb->top[1].ref >= 0 )
            mvt_add_cand( h, mb, mb->top );
    }

    /* Drop the ones that are too bad for any neighbours to make up for it. */
    int i_best = MVT_COST_MAX, i_cand = 0;
    for( int i = 0; i < mb->i_cand; i++ )
        i_best = X264_MIN( i_best, mb->cand[i].i_dist + mb->cand[i].i_bits );
    for( int i = 0; i < mb->i_cand; i++ )
        if( X264_MIN( mb->cand[i].i_dist + mb->cand[i].i_bits, mb->cand[i].i_ssd ) <= i_best + 24*256 )
            mb->cand[i_cand++] = mb->cand[i];
    mb->i_cand = i_cand;

    for( int i = 0; i < 8; i++ )
        mb->cost_cache[i].i_flags = -1;
}

static void mvt_init_row( x264_t *h, int b_below, int i_mb_y )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    mvt_mb_t *row = t->row[b_below];
    int i_start = b_below ? 0 : t->i_mb_x_start;
    int i_end = b_below ? t->i_below_end : t->i_mb_x_end;
    int i_mvy_max = h->mb.mv_max_spel[1];
    int i_mb_xy = h->mb.i_mb_xy;
    int i_me_method = h->mb.i_me_method;
    int i_subpel_refine = h->mb.i_subpel_refine;
    int b_chroma_me = h->mb.b_chroma_me;
    int mv_min_spel[2] = { h->mb.mv_min_spel[0], h->mb.mv_min_spel[1] };
    int mv_max_spel[2] = { h->mb.mv_max_spel[0], h->mb.mv_max_spel[1] };
    ALIGNED_8( int16_t mv_limit_fpel[2][2] );
    CP64( mv_limit_fpel, h->mb.mv_limit_fpel );

    if( b_below )
    {
        int i_frame_max = X264_MIN( 4*(16*(h->mb.i_mb_height - i_mb_y - 1) + 24), 4*h->param.analyse.i_mv_range - 1 );
        /* With frame threads, the part of the references that is known to be available is that for the current row. */
        i_mvy_max = h->i_thread_frames > 1 ? X264_MIN( i_mvy_max - 4*16, i_frame_max ) : i_frame_max;
    }

    h->mb.i_me_method = X264_MIN( i_me_method, X264_ME_HEX );
    h->mb.i_subpel_refine = 5;
    h->mb.b_chroma_me = 0;
    for( int x = i_start; x < i_end; x++ )
    {
        mvt_mb_t *mb = &row[x];
        h->mb.i_mb_xy = x + i_mb_y * h->mb.i_mb_stride;
        int i_qp = x264_ratecontrol_mb_qp( h );
        /* Usually the current row was already searched when it was the one below. */
        int b_done = !b_below && t->i_below_slice == h->sh.i_first_mb && !h->mb.b_reencode_mb && mb->i_cand
                     && mb->i_mb_xy == h->mb.i_mb_xy && mb->i_frame == h->fenc->i_frame && mb->i_qp == i_qp;
        if( b_done && mb->mv_max[1] < i_mvy_max )
        {
            /* There may be something better outside of the range that was available back then. */
            for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
                for( int i = 0; i < t->i_ref[l]; i++ )
                    b_done &= MVY(mb->me_mv[l][i]) < mb->mv_max[1] - 4*7;
            mb->mv_max[1] = i_mvy_max;
        }
        if( !b_done )
            mvt_init_mb( h, mb, x, i_mb_y, i_qp, i_mvy_max );
        if( b_below )
        {
            mvt_mb_t *top = &t->row[0][x];
            memcpy( mb->top, top->est, sizeof(mb->top) );
            memcpy( mb->topright, x+1 < h->mb.i_mb_width ? top[1].est : x ? top[-1].est : mvt_unavailable, sizeof(mb->topright) );
        }
        else
        {
            mvt_coded_motion( h, x, i_mb_y-1, 0, mb->top );
            mvt_coded_motion( h, x+1, i_mb_y-1, 0, mb->topright );
            if( mb->topright[0].ref == -2 )
                mvt_coded_motion( h, x-1, i_mb_y-1, 1, mb->topright );
        }
        if( !b_done )
            mvt_search_mb( h, mb, x > i_start ? mb[-1].est : mvt_unavailable );
    }
    h->mb.i_mb_xy = i_mb_xy;
    h->mb.i_me_method = i_me_method;
    h->mb.i_subpel_refine = i_subpel_refine;
    h->mb.b_chroma_me = b_chroma_me;
    for( int i = 0; i < 2; i++ )
    {
        h->mb.mv_min_spel[i] = mv_min_spel[i];
        h->mb.mv_max_spel[i] = mv_max_spel[i];
    }
    CP64( h->mb.mv_limit_fpel, mv_limit_fpel );

    for( int x = i_start; x < i_end; x++ )
    {
        row[x].i_pan_bits = 0;
        if( h->sh.i_type == SLICE_TYPE_B && (t->b_pan[0] || t->b_pan[1]) )
        {
            /* If one of the neighbours clearly isn't part of the pan there's no choice. */
            int8_t *evidence = &h->fenc->pan_evidence[row[x].i_mb_xy];
            if( (!x || evidence[-1] > -MVT_PAN_CLEAR) && (!i_mb_y || evidence[-h->mb.i_mb_stride] > -MVT_PAN_CLEAR) )
                row[x].i_pan_bits = mvt_pan_bits( h, row[x].i_mb_xy, MVT_PAN_BITS_B );
        }
        mvt_init_cands( h, &row[x], x > i_start, x+1 < i_end );
    }
}

static void mvt_viterbi( x264_t *h )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    for( int x = t->i_mb_x_end-1; x >= t->i_mb_x_start; x-- )
    {
        mvt_mb_t *mb = &t->row[0][x];
        int i_min = MVT_COST_MAX;
        for( int i = 0; i < mb->i_cand; i++ )
        {
            mb->cand[i].i_togo = mvt_cost_row( h, x, mb->cand[i].m ) + mvt_cost_below( h, x, mb->cand[i].m );
            i_min = X264_MIN( i_min, mb->cand[i].i_togo );
        }
        for( int i = 0; i < mb->i_cand; i++ )
            mb->cand[i].i_togo -= i_min;
    }

    /* The final path is up to the regular analysis, but until then the one of the trellis is a better guess than the
     * results of the search. */
    const mvt_motion_t *a = mvt_unavailable;
    for( int x = t->i_mb_x_start; x < t->i_mb_x_end; x++ )
    {
        mvt_mb_t *mb = &t->row[0][x];
        mvt_motion_t skip[2];
        int i_best = MVT_COST_MAX;
        for( int i = 0; i < mb->i_cand; i++ )
        {
            mvt_cand_t *cand = &mb->cand[i];
            int i_cost = cand->i_dist + cand->i_bits + cand->i_togo;
            for( int l = 0; l < 2; l++ )
                if( cand->m[l].ref >= 0 )
                    i_cost += mvt_mvd_cost( t, cand->m[l].mv, mvt_predict_mv( cand->m[l].ref, &a[l], &mb->top[l], &mb->topright[l] ) );
            if( i_cost < i_best )
            {
                i_best = i_cost;
                memcpy( mb->est, cand->m, sizeof(mb->est) );
            }
        }
        if( mvt_skip_motion( h, mb, a, mb->top, mb->topright, skip ) )
        {
            int i_dist, i_ssd;
            mvt_dist_skip( h, mb, skip, &i_dist, &i_ssd );
            int i_cost = mvt_skip_cost( h, i_dist, i_ssd );
            if( i_cost < i_best && i_cost + mvt_togo( h, mb, skip ) < i_best )
                memcpy( mb->est, skip, sizeof(mb->est) );
        }
        else if( mb->b_temporal && mvt_skip_cost( h, mb->i_direct_dist, mb->i_direct_ssd ) < i_best )
            memcpy( mb->est, mb->direct, sizeof(mb->est) );
        a = mb->est;
    }
}

/* To be called before the analysis of each mb. */
static void mvt_analyse_init( x264_t *h, int b_mbrd )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    int i_mb_x = h->mb.i_mb_x;
    if( i_mb_x == 0 || h->mb.i_mb_xy == h->sh.i_first_mb )
    {
        t->b_active = h->param.analyse.b_mv_trellis && b_mbrd && h->sh.i_type != SLICE_TYPE_I;
        if( !t->b_active )
            return;

        for( int l = 0; l < 2; l++ )
        {
            t->i_ref[l] = 0;
            /* The second ref of list1 is rarely useful. */
            for( int i = 0; i < h->i_ref[l] && t->i_ref[l] < MVT_MAX_REFS - l; i++ )
                if( h->sh.i_type == SLICE_TYPE_B || i != h->mb.ref_blind_dupe )
                    t->refs[l][t->i_ref[l]++] = i;
        }

        mvt_mb_t *below = t->row[1];
        t->row[1] = t->row[0];
        t->row[0] = below;

        int i_mbs = h->sh.i_last_mb - h->mb.i_mb_xy + 1;
        t->i_mb_x_start = i_mb_x;
        t->i_mb_x_end = X264_MIN( h->mb.i_mb_width, i_mb_x + i_mbs );
        i_mbs -= t->i_mb_x_end - i_mb_x;
        mvt_init_pan( h );
        mvt_init_row( h, 0, h->mb.i_mb_y );
        t->i_below_end = X264_MIN( h->mb.i_mb_width, i_mbs );
        /* The left part of the row below would depend on another slice, and the motion search needs the zero vector. */
        if( i_mb_x || (h->i_thread_frames > 1 && h->mb.mv_max_spel[1] < 4*(16 + 6)) )
            t->i_below_end = 0;
        t->i_below_slice = h->sh.i_first_mb;
        if( t->i_below_end )
            mvt_init_row( h, 1, h->mb.i_mb_y+1 );
        mvt_viterbi( h );
    }
    else if( !t->b_active )
        return;
    else
        /* The left mb is final now. */
        mvt_coded_motion( h, i_mb_x-1, h->mb.i_mb_y, 0, t->row[0][i_mb_x-1].est );

    t->i_base_penalty = -1;
    for( int i = 0; i < 4; i++ )
    {
        t->part_base[i] = -1;
        t->penalty_cache[i].b_valid = 0;
    }

    t->i_pan_bits = t->i_static_bits = 0;
    /* If the mb clearly isn't part of the pan there's no choice. */
    if( (t->b_pan[0] || t->b_pan[1]) && h->fenc->pan_evidence[h->mb.i_mb_xy] > -MVT_PAN_CLEAR )
    {
        /* What is new in a P-frame has nothing to follow the pan with. */
        if( h->sh.i_type == SLICE_TYPE_P
            && mvt_pan_is_inside( h, h->mb.i_mb_x, h->mb.i_mb_y, t->pan[0][0].mv[0], t->pan[0][0].mv[1] ) )
            t->i_pan_bits = mvt_pan_bits( h, h->mb.i_mb_xy, MVT_PAN_BITS_P );
        /* Static mbs matter if there are B-frames still to come that have this frame as their future ref. */
        if( h->fdec->b_kept_as_ref && h->fenc->i_frame - h->fref[0][0]->i_frame > 1 )
            t->i_static_bits = mvt_pan_bits( h, h->mb.i_mb_xy, MVT_STATIC_BITS );
    }
}

/****************************************************************************
 * Forward pass
 ****************************************************************************/

/* Effect of the current mb on later ones, given the motion of its top right (a) and bottom left (b) block. */
static int mvt_motion_penalty( x264_t *h, const mvt_motion_t *a, const mvt_motion_t *b )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    for( int i = 0; i < 4; i++ )
        if( t->penalty_cache[i].b_valid && mvt_motion_equal( t->penalty_cache[i].a, a ) && mvt_motion_equal( t->penalty_cache[i].b, b ) )
            return t->penalty_cache[i].i_cost;
    int idx = t->i_penalty_cache++ & 3;
    t->penalty_cache[idx].b_valid = 1;
    memcpy( t->penalty_cache[idx].a, a, sizeof(t->penalty_cache[idx].a) );
    memcpy( t->penalty_cache[idx].b, b, sizeof(t->penalty_cache[idx].b) );
    t->penalty_cache[idx].i_cost = mvt_cost_row( h, h->mb.i_mb_x, a ) + mvt_cost_below( h, h->mb.i_mb_x, b );
    return t->penalty_cache[idx].i_cost;
}

/* The candidate with the least effect on later mbs. */
static ALWAYS_INLINE const mvt_motion_t *mvt_base_motion( mvt_mb_t *mb )
{
    int i = 0;
    while( i < mb->i_cand-1 && mb->cand[i].i_togo )
        i++;
    return mb->cand[i].m;
}

static int mv_trellis_penalty( x264_t *h )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    if( !t || !t->b_active )
        return 0;

    mvt_motion_t m[2][2] = { { { 0, -1 }, { 0, -1 } }, { { 0, -1 }, { 0, -1 } } };
    if( !IS_INTRA( h->mb.i_type ) )
    {
        /* The subpel refinement only updates the first 4x4 block of a partition in the cache. */
        static const uint8_t part_idx[2][17] =
        {
            { [D_16x16] = 0, [D_16x8] = 0, [D_8x16] = 4, [D_8x8] = 4 },
            { [D_16x16] = 0, [D_16x8] = 8, [D_8x16] = 0, [D_8x8] = 8 }
        };
        int idx[2] = { 5, 10 };
        if( !IS_SKIP( h->mb.i_type ) && !IS_DIRECT( h->mb.i_type ) )
        {
            idx[0] = part_idx[0][h->mb.i_partition];
            idx[1] = part_idx[1][h->mb.i_partition];
            if( h->mb.i_type == P_8x8 )
            {
                int i_sub1 = h->mb.i_sub_partition[1], i_sub2 = h->mb.i_sub_partition[2];
                idx[0] += i_sub1 == D_L0_4x8 || i_sub1 == D_L0_4x4;
                idx[1] += (i_sub2 == D_L0_8x4 || i_sub2 == D_L0_4x4) * 2;
            }
        }
        for( int i = 0; i < 2; i++ )
            for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
            {
                m[i][l].ref = h->mb.cache.ref[l][x264_scan8[idx[i]]];
                if( m[i][l].ref >= 0 )
                    m[i][l].mv = M32( h->mb.cache.mv[l][x264_scan8[idx[i]]] );
            }
    }

    if( t->i_base_penalty < 0 )
    {
        const mvt_motion_t *base = mvt_base_motion( &t->row[0][h->mb.i_mb_x] );
        t->i_base_penalty = mvt_motion_penalty( h, base, base );
    }
    return x264_clip3( mvt_motion_penalty( h, m[0], m[1] ) - t->i_base_penalty, 0, 256*256 )
           + mvt_pan_penalty( t, m[0] ) + mvt_pan_penalty( t, m[1] );
}

/****************************************************************************
 * Partitions
 ****************************************************************************/
enum { MVT_L0, MVT_L1, MVT_BI, MVT_DIRECT };
static const uint8_t mvt_part_type[4] = { D_L0_8x8, D_L1_8x8, D_BI_8x8, D_DIRECT_8x8 };

/* Dimensions are in units of 4 pixels. b_corner: contains the top right (1) and/or bottom left (2) block */
static const struct { uint8_t x, y, w, h, i4, b_corner; } mvt_part[4][4] =
{
    [D_8x8-D_8x8]   = { { 0,0,2,2, 0,0 }, { 2,0,2,2, 4,1 }, { 0,2,2,2, 8,2 }, { 2,2,2,2, 12,0 } },
    [D_16x8-D_8x8]  = { { 0,0,4,2, 0,1 }, { 0,2,4,2, 8,2 } },
    [D_8x16-D_8x8]  = { { 0,0,2,4, 0,2 }, { 2,0,2,4, 4,1 } },
    [D_16x16-D_8x8] = { { 0,0,4,4, 0,3 } },
};
static const uint8_t mvt_part_count[4] = { [D_8x8-D_8x8] = 4, [D_16x8-D_8x8] = 2, [D_8x16-D_8x8] = 2, [D_16x16-D_8x8] = 1 };

static int mvt_dist_8x8( x264_t *h, mvt_mb_t *mb, pixel *pix, int i8 )
{
    int i_offset = 8*(i8&1) + 8*(i8>>1)*16;
    return mvt_dist_cost( mb, h->pixf.satd[PIXEL_8x8]( mb->fenc + i_offset, FENC_STRIDE, pix + i_offset, 16 ),
                              h->pixf.ssd[PIXEL_8x8]( mb->fenc + i_offset, FENC_STRIDE, pix + i_offset, 16 ), 8, NULL );
}

static void mvt_pool_add( x264_t *h, int i_list, int i_ref, uint32_t mv )
{
    mvt_pool_t *pool = h->mvtrellis->pool;
    mvt_mb_t *mb = &h->mvtrellis->row[0][h->mb.i_mb_x];
    int i_mv = pool->i_mv[i_list];
    if( i_ref < 0 || i_ref >= h->i_ref[i_list] || i_mv == MVT_POOL_SIZE ||
        MVX(mv) < h->mb.mv_min_spel[0] || MVX(mv) > h->mb.mv_max_spel[0] ||
        MVY(mv) < h->mb.mv_min_spel[1] || MVY(mv) > h->mb.mv_max_spel[1] )
        return;
    for( int i = 0; i < i_mv; i++ )
        if( pool->mv[i_list][i].m.mv == mv && pool->mv[i_list][i].m.ref == i_ref )
            return;
    pool->mv[i_list][i_mv].m.mv = mv;
    pool->mv[i_list][i_mv].m.ref = i_ref;
    mvt_mc( h, mb, pool->pix[i_list][i_mv], i_list, &pool->mv[i_list][i_mv].m, 0, 16 );
    for( int i8 = 0; i8 < 4; i8++ )
        pool->mv[i_list][i_mv].i_dist[i8] = mvt_dist_8x8( h, mb, pool->pix[i_list][i_mv], i8 );
    pool->i_mv[i_list]++;
}

static void mvt_pool_init( x264_t *h, x264_mb_analysis_t *a )
{
    mvt_pool_t *pool = h->mvtrellis->pool;
    mvt_mb_t *mb = &h->mvtrellis->row[0][h->mb.i_mb_x];
    pool->i_mv[0] = pool->i_mv[1] = 0;
    memset( pool->bi_done, 0, sizeof(pool->bi_done) );

    for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
    {
        /* trellis */
        for( int i = 0; i < mb->i_cand; i++ )
            mvt_pool_add( h, l, mb->cand[i].m[l].ref, mb->cand[i].m[l].mv );
        /* neighbours */
        static const int8_t neighbour[5] = { X264_SCAN8_0-1, X264_SCAN8_0-1+3*8, X264_SCAN8_0-8, X264_SCAN8_0-8+3, X264_SCAN8_0-8+4 };
        for( int i = 0; i < 5; i++ )
            mvt_pool_add( h, l, h->mb.cache.ref[l][neighbour[i]], M32( h->mb.cache.mv[l][neighbour[i]] ) );
        /* regular motion search */
        x264_mb_analysis_list_t *lX = l ? &a->l1 : &a->l0;
        x264_me_t *me[10] = { &lX->me16x16,  &lX->bi16x16,   &lX->me8x8[0],  &lX->me8x8[1],  &lX->me8x8[2],
                              &lX->me8x8[3], &lX->me16x8[0], &lX->me16x8[1], &lX->me8x16[0], &lX->me8x16[1] };
        for( int i = 0; i < 10; i++ )
            mvt_pool_add( h, l, me[i]->i_ref, M32( me[i]->mv ) );
    }

    pool->b_direct = h->sh.i_type == SLICE_TYPE_B && a->b_direct_available;
    if( pool->b_direct )
        for( int i8 = 0; i8 < 4; i8++ )
        {
            int i_satd = 0, i_ssd = 0;
            for( int l = 0; l < 2; l++ )
            {
                pool->direct[i8][l].ref = h->mb.cache.direct_ref[l][i8];
                pool->direct[i8][l].mv = h->mb.cache.direct_ref[l][i8] >= 0 ? M32( h->mb.cache.direct_mv[l][i8] ) : 0;
            }
            mvt_satd_ssd( h, mb, pool->direct[i8], i8, 8, &i_satd, &i_ssd );
            pool->i_direct_dist[i8] = mvt_dist_cost( mb, i_satd, i_ssd, 8, NULL );
        }
}

/* Effect of a partition on later mbs, relative to the best candidate of the trellis. */
static int mvt_part_penalty( x264_t *h, const mvt_motion_t *m, int b_corner )
{
    x264_mvtrellis_t *t = h->mvtrellis;
    int i_mb_x = h->mb.i_mb_x;
#define PENALTY( m ) ((b_corner&1 ? mvt_cost_row( h, i_mb_x, m ) : 0) + (b_corner&2 ? mvt_cost_below( h, i_mb_x, m ) : 0))
    if( t->part_base[b_corner] < 0 )
    {
        const mvt_motion_t *base = mvt_base_motion( &t->row[0][i_mb_x] );
        t->part_base[b_corner] = PENALTY( base );
    }
    return PENALTY( m ) - t->part_base[b_corner] + (h->sh.i_type == SLICE_TYPE_B && b_corner&1 ? mvt_pan_penalty( t, m ) : 0);
#undef PENALTY
}

static void mvt_cache_parts( x264_t *h, int i_shape, const mvt_parts_t *parts, int i_count )
{
    for( int i = 0; i < i_count; i++ )
        for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
        {
            int x = mvt_part[i_shape][i].x, y = mvt_part[i_shape][i].y;
            int width = mvt_part[i_shape][i].w, height = mvt_part[i_shape][i].h;
            x264_macroblock_cache_ref( h, x, y, width, height, l, parts->m[i][l].ref );
            x264_macroblock_cache_mv( h, x, y, width, height, l, parts->m[i][l].mv );
        }
}

/* Extend a set of motion for the first i partitions by the best choices for the next one. */
static void mvt_search_part( x264_t *h, int i_shape, int i, const mvt_parts_t *prev, mvt_parts_t *next, int *p_next )
{
    static const uint8_t type_bits[2][4][4] =
    {
        { [D_8x8-D_8x8] = { 1 } },
        { [D_8x8-D_8x8] = { 3, 3, 5, 1 }, [D_16x8-D_8x8] = { 0, 0, 1 }, [D_8x16-D_8x8] = { 0, 0, 1 }, [D_16x16-D_8x8] = { 3, 3, 5 } }
    };
    ALIGNED_ARRAY_64( pixel, pix,[16*16] );
    x264_mvtrellis_t *t = h->mvtrellis;
    mvt_pool_t *pool = t->pool;
    mvt_mb_t *mb = &t->row[0][h->mb.i_mb_x];
    int b_bipred = h->sh.i_type == SLICE_TYPE_B;
    int x = mvt_part[i_shape][i].x, y = mvt_part[i_shape][i].y;
    int width = mvt_part[i_shape][i].w, height = mvt_part[i_shape][i].h;
    int b_corner = mvt_part[i_shape][i].b_corner;
    int blocks[4], i_blocks = 0;
    int best[2][MVT_BI_CANDS], costs[2][MVT_BI_CANDS], i_best[2] = {0};

    for( int i8 = 0; i8 < 4; i8++ )
        if( 2*(i8&1) >= x && 2*(i8&1) < x+width && (i8&2) >= y && (i8&2) < y+height )
            blocks[i_blocks++] = i8;

#define TRY_MOTION( i_type, motion, cost )\
{\
    int i_total = prev->i_cost + (cost) + type_bits[b_bipred][i_shape][i_type] * 256;\
    if( *p_next < MVT_BEAM_SIZE || i_total < next[MVT_BEAM_SIZE-1].i_cost )\
    {\
        if( b_corner )\
            i_total += mvt_part_penalty( h, motion, b_corner );\
        if( *p_next < MVT_BEAM_SIZE || i_total < next[MVT_BEAM_SIZE-1].i_cost )\
        {\
            int pos = *p_next < MVT_BEAM_SIZE ? (*p_next)++ : MVT_BEAM_SIZE-1;\
            for( ; pos > 0 && next[pos-1].i_cost > i_total; pos-- )\
                next[pos] = next[pos-1];\
            next[pos] = *prev;\
            memcpy( next[pos].m[i], motion, sizeof(next[pos].m[i]) );\
            next[pos].type[i] = i_type;\
            next[pos].i_cost = i_total;\
        }\
    }\
}

    for( int l = 0; l <= b_bipred; l++ )
    {
        uint32_t mvp[X264_REF_MAX*2];
        uint32_t i_mvp_mask = 0;
        for( int j = 0; j < pool->i_mv[l]; j++ )
        {
            int i_ref = pool->mv[l][j].m.ref;
            if( !(i_mvp_mask & (1U << i_ref)) )
            {
                ALIGNED_4( int16_t tmp[2] );
                x264_macroblock_cache_ref( h, x, y, width, height, l, i_ref );
                x264_mb_predict_mv( h, l, mvt_part[i_shape][i].i4, width, tmp );
                mvp[i_ref] = M32( tmp );
                i_mvp_mask |= 1U << i_ref;
            }
            int i_cost = mvt_mvd_cost( t, pool->mv[l][j].m.mv, mvp[i_ref] ) + mvt_ref_cost( h, l, i_ref );
            for( int k = 0; k < i_blocks; k++ )
                i_cost += pool->mv[l][j].i_dist[blocks[k]];
            if( i_best[l] == MVT_BI_CANDS && i_cost >= costs[l][MVT_BI_CANDS-1] )
                continue;
            int pos = i_best[l] < MVT_BI_CANDS ? i_best[l]++ : MVT_BI_CANDS-1;
            for( ; pos > 0 && costs[l][pos-1] > i_cost; pos-- )
            {
                costs[l][pos] = costs[l][pos-1];
                best[l][pos] = best[l][pos-1];
            }
            costs[l][pos] = i_cost;
            best[l][pos] = j;
        }
        for( int j = 0; j < i_best[l]; j++ )
        {
            mvt_motion_t m[2] = { { 0, -1 }, { 0, -1 } };
            m[l] = pool->mv[l][best[l][j]].m;
            TRY_MOTION( l ? MVT_L1 : MVT_L0, m, costs[l][j] );
        }
    }

    for( int j0 = 0; j0 < i_best[0]; j0++ )
        for( int j1 = 0; j1 < i_best[1]; j1++ )
        {
            int i0 = best[0][j0], i1 = best[1][j1];
            mvt_motion_t m[2] = { pool->mv[0][i0].m, pool->mv[1][i1].m };
            int i_bi_cost = costs[0][j0] + costs[1][j1];
            for( int k = 0; k < i_blocks; k++ )
            {
                int i8 = blocks[k];
                if( !(pool->bi_done[i0][i1] & (1<<i8)) )
                {
                    int i_offset = 8*(i8&1) + 8*(i8>>1)*16;
                    h->mc.avg[PIXEL_8x8]( pix+i_offset, 16, pool->pix[0][i0]+i_offset, 16, pool->pix[1][i1]+i_offset, 16,
                                          h->mb.bipred_weight[m[0].ref][m[1].ref] );
                    pool->bi_dist[i0][i1][i8] = mvt_dist_8x8( h, mb, pix, i8 );
                    pool->bi_done[i0][i1] |= 1<<i8;
                }
                i_bi_cost += pool->bi_dist[i0][i1][i8] - pool->mv[0][i0].i_dist[i8] - pool->mv[1][i1].i_dist[i8];
            }
            TRY_MOTION( MVT_BI, m, i_bi_cost );
        }

    if( pool->b_direct && i_shape == D_8x8-D_8x8 )
        TRY_MOTION( MVT_DIRECT, pool->direct[i], pool->i_direct_dist[i] );
#undef TRY_MOTION
}

/* Find the best sets of motion for a partition shape. Partitions depend on the previous ones in the same way as mbs do,
 * but there are few enough of them to simply keep the best sets while going through them in coding order. */
static int mvt_search_shape( x264_t *h, int i_partition, mvt_parts_t *parts )
{
    int i_shape = i_partition - D_8x8;
    int i_count = mvt_part_count[i_shape];
    mvt_parts_t beam[2][MVT_BEAM_SIZE];
    int i_beam[2] = { 1, 0 };
    memset( &beam[0][0], 0, sizeof(mvt_parts_t) );
    h->mb.i_partition = i_partition;
    for( int i = 0; i < i_count; i++ )
    {
        int cur = i&1;
        i_beam[!cur] = 0;
        for( int j = 0; j < i_beam[cur]; j++ )
        {
            mvt_cache_parts( h, i_shape, &beam[cur][j], i );
            mvt_search_part( h, i_shape, i, &beam[cur][j], beam[!cur], &i_beam[!cur] );
        }
    }
    memcpy( parts, beam[i_count&1], i_beam[i_count&1]*sizeof(mvt_parts_t) );
    return i_beam[i_count&1];
}

static x264_me_t *mvt_part_me( x264_mb_analysis_t *a, int i_partition, int i_list, int i, int i_type )
{
    x264_mb_analysis_list_t *lX = i_list ? &a->l1 : &a->l0;
    return i_partition == D_16x16 ? (i_type == MVT_BI ? &lX->bi16x16 : &lX->me16x16) :
           i_partition == D_16x8  ? &lX->me16x8[i] :
           i_partition == D_8x16  ? &lX->me8x16[i] : &lX->me8x8[i];
}

/* RD-check a set of motion, and replace the best one found so far for the same shape if it's better. */
static void mvt_rd_check( x264_t *h, x264_mb_analysis_t *a, int i_partition, const mvt_parts_t *parts )
{
    static const uint8_t mb_type[3] = { B_L0_L0, B_L1_L1, B_BI_BI };
    static const uint8_t pixel_size[4] = { [D_8x8-D_8x8] = PIXEL_8x8, [D_16x8-D_8x8] = PIXEL_16x8, [D_8x16-D_8x8] = PIXEL_8x16, [D_16x16-D_8x8] = PIXEL_16x16 };
    int i_shape = i_partition - D_8x8;
    int i_count = mvt_part_count[i_shape];
    int b_bipred = h->sh.i_type == SLICE_TYPE_B;
    int i_type0 = parts->type[0];
    int *p_rd = i_partition == D_16x16 ? (i_type0 == MVT_BI ? &a->i_rd16x16bi : i_type0 == MVT_L1 ? &a->l1.i_rd16x16 : &a->l0.i_rd16x16) :
                i_partition == D_16x8  ? (b_bipred ? &a->i_rd16x8bi : &a->l0.i_cost16x8) :
                i_partition == D_8x16  ? (b_bipred ? &a->i_rd8x16bi : &a->l0.i_cost8x16) :
                                         (b_bipred ? &a->i_rd8x8bi  : &a->l0.i_cost8x8);
    int *p_types = i_partition == D_16x8 ? a->i_mb_partition16x8 : a->i_mb_partition8x16;
    int *p_mb_type = i_partition == D_16x8 ? &a->i_mb_type16x8 : &a->i_mb_type8x16;

    /* Ignore the ones that were already checked, or that are a complicated way to code 16x16. */
    int b_same = *p_rd < COST_MAX;
    int b_uniform = i_count > 1;
    for( int i = 0; i < i_count; i++ )
    {
        int i_type = parts->type[i];
        if( i_partition != D_16x16 )
            b_same &= mvt_part_type[i_type] == (i_partition == D_8x8 ? h->mb.i_sub_partition[i] : b_bipred ? p_types[i] : D_L0_8x8);
        for( int l = 0; l < 2 && b_same && i_type != MVT_DIRECT; l++ )
            if( parts->m[i][l].ref >= 0 )
            {
                x264_me_t *me = mvt_part_me( a, i_partition, l, i, i_type );
                b_same = me->i_ref == parts->m[i][l].ref && M32( me->mv ) == parts->m[i][l].mv;
            }
        b_uniform &= i_type == i_type0 && (i_type == MVT_DIRECT || mvt_motion_equal( parts->m[i], parts->m[0] ));
    }
    if( b_same || b_uniform )
        return;

    x264_me_t me_bak[4][2];
    int types_bak[2] = { p_types[0], p_types[1] };
    int i_mb_type_bak = *p_mb_type;
    uint32_t i_sub_partition_bak = M32( h->mb.i_sub_partition );

    for( int i = 0; i < i_count; i++ )
    {
        int i_type = parts->type[i];
        int x = 4*mvt_part[i_shape][i].x, y = 4*mvt_part[i_shape][i].y;
        for( int l = 0; l < 2; l++ )
            if( parts->m[i][l].ref >= 0 && i_type != MVT_DIRECT )
            {
                int i_ref = parts->m[i][l].ref;
                x264_me_t *me = mvt_part_me( a, i_partition, l, i, i_type );
                h->mc.memcpy_aligned( &me_bak[i][l], me, sizeof(x264_me_t) );
                me->i_pixel = pixel_size[i_shape];
                LOAD_FENC( me, h->mb.pic.p_fenc, x, y );
                LOAD_HPELS( me, h->mb.pic.p_fref[l][i_ref], l, i_ref, x, y );
                if( !b_bipred )
                {
                    LOAD_WPELS( me, h->mb.pic.p_fref_w[i_ref], l, i_ref, x, y );
                }
                me->i_ref_cost = REF_COST( l, i_ref );
                M32( me->mv ) = parts->m[i][l].mv;
            }
        if( i_partition == D_8x8 )
            h->mb.i_sub_partition[i] = mvt_part_type[i_type];
        else if( i_partition != D_16x16 && b_bipred )
            p_types[i] = mvt_part_type[i_type];
    }

    h->mb.i_partition = i_partition;
    if( i_partition == D_8x8 )
        h->mb.i_type = b_bipred ? B_8x8 : P_8x8;
    else if( !b_bipred )
        h->mb.i_type = P_L0;
    else if( i_partition == D_16x16 )
        h->mb.i_type = mb_type[i_type0];
    else
        h->mb.i_type = *p_mb_type = B_L0_L0 + (p_types[0]>>2) * 3 + (p_types[1]>>2);
    analyse_update_cache( h, a );

    for( int i = 0; i < i_count; i++ )
        for( int l = 0; l < 2; l++ )
            if( parts->m[i][l].ref >= 0 && parts->type[i] != MVT_DIRECT )
            {
                x264_me_t *me = mvt_part_me( a, i_partition, l, i, parts->type[i] );
                x264_mb_predict_mv( h, l, mvt_part[i_shape][i].i4, mvt_part[i_shape][i].w, me->mvp );
                me->cost_mv = a->p_cost_mv[me->mv[0]-me->mvp[0]] + a->p_cost_mv[me->mv[1]-me->mvp[1]];
            }
    if( h->mb.i_type == B_BI_BI && i_partition == D_16x16 )
    {
        x264_me_refine_bidir_satd( h, &a->l0.bi16x16, &a->l1.bi16x16, h->mb.bipred_weight[a->l0.bi16x16.i_ref][a->l1.bi16x16.i_ref] );
        analyse_update_cache( h, a );
    }

    int i_rd = rd_cost_mb( h, a->i_lambda2 );
    if( h->mb.i_type == B_8x8 )
        x264_macroblock_cache_skip( h, 0, 0, 4, 4, 0 );
    if( i_rd < *p_rd )
    {
        *p_rd = i_rd;
        return;
    }

    for( int i = 0; i < i_count; i++ )
        for( int l = 0; l < 2; l++ )
            if( parts->m[i][l].ref >= 0 && parts->type[i] != MVT_DIRECT )
                h->mc.memcpy_aligned( mvt_part_me( a, i_partition, l, i, parts->type[i] ), &me_bak[i][l], sizeof(x264_me_t) );
    M32( h->mb.i_sub_partition ) = i_sub_partition_bak;
    p_types[0] = types_bak[0];
    p_types[1] = types_bak[1];
    *p_mb_type = i_mb_type_bak;
}

/* Look for better motion than what the regular search has found. */
static void mvt_analyse_inter( x264_t *h, x264_mb_analysis_t *a, int b_partitions )
{
    static const uint8_t partition[4] = { D_16x16, D_16x8, D_8x16, D_8x8 };
    static const uint8_t partition_bits[2][4] = { { 0, 2, 2, 2 }, { 0, 0, 0, 9 } };
    int b_bipred = h->sh.i_type == SLICE_TYPE_B;
    mvt_parts_t parts[4][MVT_BEAM_SIZE];
    int i_parts[4];
    int i_best = MVT_COST_MAX;
    if( !h->mvtrellis || !h->mvtrellis->b_active )
        return;
    if( !(h->param.analyse.inter & (b_bipred ? X264_ANALYSE_BSUB16x16 : X264_ANALYSE_PSUB16x16)) )
        b_partitions = 0;

    mvt_pool_init( h, a );
    for( int i = 0; i < (b_partitions ? 4 : 1); i++ )
    {
        i_parts[i] = mvt_search_shape( h, partition[i], parts[i] );
        for( int j = 0; j < i_parts[i]; j++ )
        {
            int i_bits = partition_bits[b_bipred][i];
            if( b_bipred && (partition[i] == D_16x8 || partition[i] == D_8x16) )
                i_bits += i_mb_b16x8_cost_table[B_L0_L0 + parts[i][j].type[0]*3 + parts[i][j].type[1]];
            parts[i][j].i_cost += i_bits * 256;
            i_best = X264_MIN( i_best, parts[i][j].i_cost );
        }
    }
    for( int i = 0; i < (b_partitions ? 4 : 1); i++ )
        for( int j = 0; j < i_parts[i]; j++ )
            if( parts[i][j].i_cost <= i_best + MVT_RD_THRESH )
                mvt_rd_check( h, a, partition[i], &parts[i][j] );
}

/* P_SKIP is about to be chosen, and i_rd16x16 is its cost. Is there anything better? */
static int mvt_pskip_beaten( x264_t *h, x264_mb_analysis_t *a )
{
    int i_rd_skip = a->l0.i_rd16x16;
    if( !h->mvtrellis || !h->mvtrellis->b_active )
        return 0;
    mvt_analyse_inter( h, a, 1 );
    int b_beaten = X264_MIN4( a->l0.i_rd16x16, a->l0.i_cost16x8, a->l0.i_cost8x16, a->l0.i_cost8x8 ) < i_rd_skip;
    a->l0.i_cost16x8 = a->l0.i_cost8x16 = a->l0.i_cost8x8 = COST_MAX;
    return b_beaten;
}

/* Same, but P_SKIP wasn't RD-checked yet. */
static int mvt_fast_pskip_beaten( x264_t *h, x264_mb_analysis_t *a )
{
    if( !h->mvtrellis || !h->mvtrellis->b_active )
        return 0;
    mvt_parts_t skip;
    memset( &skip, 0, sizeof(skip) );
    skip.m[0][0].mv = M32( h->mb.cache.pskip_mv );
    skip.m[0][1].ref = -1;
    mb_init_fenc_cache( h, a->i_mbrd >= 2 || h->param.analyse.inter & X264_ANALYSE_PSUB8x8 );
    h->mb.b_skip_mc = 0;
    a->l0.i_rd16x16 = COST_MAX;
    mvt_rd_check( h, a, D_16x16, &skip );
    int b_beaten = mvt_pskip_beaten( h, a );
    a->l0.i_rd16x16 = COST_MAX;
    a->l0.me16x16.cost = INT_MAX;
    return b_beaten;
}
