/*****************************************************************************
 * coherentme.c: motion that also suits the neighbours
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

/* The next mbs inherit the motion of the current one through skip, direct and MV prediction, but neither the motion search
 * nor the RD costs take that into account. This does so in a simple way:
 *
 * - The RD cost of motion includes a part of the error that it would cause in the mbs to the right and below.
 *   (coh_neighbour_cost)
 *
 * - The motion of the neighbours and that from the lookahead get a RD check as well, not only the result of the motion
 *   search. (coh_analyse_inter)
 *
 * - Flat areas are predicted equally well by all motion, including none at all, and that's what skip and direct begin with at
 *   the edges of the frame. So most of a pan over a flat background would stand still. If the lookahead finds that a large
 *   part of the frame has got the same motion, it costs something to differ from it. (coh_lookahead_pan, coh_pan_bits) */

#define COH_NEIGHBOUR_BITS 60 /* max cost of the bad prediction of a neighbour, as it doesn't have to use the motion */
#define COH_PAN_BITS       24 /* max cost of motion that differs from the pan */
#define COH_PAN_SHARE      20 /* percentage of the mbs that have to follow the pan */
#define COH_FOLLOWS        16 /* evidence that's enough to say that a mb follows the pan, a quarter of the max */

/* How badly does a MV predict a mb in the lowres planes? */
static int coh_lowres_satd( x264_t *h, x264_frame_t *fenc, x264_frame_t *fref, int i_mb_xy, int i_mvx, int i_mvy )
{
    ALIGNED_ARRAY_16( pixel, pix,[8*8] );
    intptr_t i_stride = 8;
    int x = i_mb_xy % h->mb.i_mb_width, y = i_mb_xy / h->mb.i_mb_width;
    /* Up to 12 pixels outside of the frame, as in slicetype_mb_cost. */
    i_mvx = x264_clip3( 32*x + i_mvx, -48, 32*h->mb.i_mb_width + 16 );
    i_mvy = x264_clip3( 32*y + i_mvy, -48, 32*h->mb.i_mb_height + 16 );
    pixel *pred = h->mc.get_ref( pix, &i_stride, fref->lowres, fref->i_stride_lowres, i_mvx, i_mvy, 8, 8, x264_weight_none );
    return h->pixf.satd[PIXEL_8x8]( fenc->lowres[0] + 8*(x + y*fenc->i_stride_lowres), fenc->i_stride_lowres, pred, i_stride );
}

/* Is there motion that a large part of the frame has in common, and which mbs follow it? */
static void coh_lookahead_pan( x264_t *h, x264_frame_t **frames, int p0, int p1, int b )
{
    x264_frame_t *fenc = frames[b];
    int8_t *evidence = fenc->pan_evidence;
    int i_width = h->mb.i_mb_width, i_mbs = h->mb.i_mb_count;
    int b_pan = 0;
    /* Start with the ref that's further away, where the motion is clearer. */
    for( int i_pass = 0; i_pass < 2; i_pass++ )
    {
        int l = i_pass ^ (p1 - b > b - p0);
        int i_dist = l ? p1 - b : b - p0;
        fenc->i_pan_dist[l] = 0;
        if( !i_dist )
            continue;
        x264_frame_t *fref = frames[l ? p1 : p0];
        int16_t (*mvs)[2] = fenc->lowres_mvs[l][i_dist-1];
        int16_t *pan = fenc->pan_mv[l];
        int i_best = 0, i_follow = 0;

        /* All mbs that move have a vote, or if there's a pan relative to the other ref, the ones that follow it. */
        for( int i = 0; i < i_mbs && !b_pan; i++ )
            evidence[i] = abs( mvs[i][0] ) > 1 || abs( mvs[i][1] ) > 1 ? COH_FOLLOWS : 0;

        /* The pan is the mean of the MVs around the most frequent one. Trying a sample of them is enough to find that. */
        x264_emms();
        for( int i = 0; i < i_mbs; i += i_mbs/64 + 1 )
        {
            int i_count = 0, sum[2] = {0};
            for( int j = 0; j < i_mbs && evidence[i] >= COH_FOLLOWS; j++ )
                if( evidence[j] >= COH_FOLLOWS && abs( mvs[i][0] - mvs[j][0] ) <= 1 && abs( mvs[i][1] - mvs[j][1] ) <= 1 )
                {
                    sum[0] += mvs[j][0];
                    sum[1] += mvs[j][1];
                    i_count++;
                }
            if( i_count > i_best )
            {
                i_best = i_count;
                pan[0] = lrintf( 2.f*sum[0]/i_count );
                pan[1] = lrintf( 2.f*sum[1]/i_count );
            }
        }
        if( !i_best )
            continue;

        /* Does it predict a mb better than zero motion, relative to the noise? The mb's own MV can be better just by chance,
         * so it only counts if it's a lot better. */
        for( int i = 0; i < i_mbs && !b_pan; i++ )
        {
            int i_pan = coh_lowres_satd( h, fenc, fref, i, pan[0]/2, pan[1]/2 );
            int i_zero = coh_lowres_satd( h, fenc, fref, i, 0, 0 );
            int i_own = fenc->lowres_mv_costs[l][i_dist-1][i];
            int i_noise = i_pan + (32 << (BIT_DEPTH-8));
            evidence[i] = x264_clip3( 64*(X264_MIN( i_zero, i_own*3/2 ) - i_pan) / i_noise, -64, 64 );
            i_follow += evidence[i] >= COH_FOLLOWS;
        }
        /* In a fade a lot of mbs can seem to follow a random MV that hardly any other mb has got. */
        b_pan |= X264_MIN( i_best, i_follow )*100 >= i_mbs*COH_PAN_SHARE;
        if( b_pan )
            fenc->i_pan_dist[l] = i_dist;
    }

    /* Flat mbs can't tell anything. What matters there are the mbs to the right and below, as they inherit the motion, so add
     * up the evidence backwards. */
    for( int i = i_mbs-1; i >= 0 && b_pan; i-- )
    {
        int i_right = i % i_width < i_width-1 ? evidence[i+1] : 0;
        int i_below = i < i_mbs-i_width ? evidence[i+i_width] : 0;
        evidence[i] = x264_clip3( evidence[i] + (i_right + i_below)/2, -64, 64 );
    }
    x264_emms();
}

/* Cost of motion that differs from the pan in bits. It isn't more than the evidence that the mb and the ones that inherit its
 * motion follow the pan. */
static int coh_pan_bits( x264_t *h, int i_list, int i_ref, int16_t *mv )
{
    int i_dist = abs( h->fref[i_list][i_ref]->i_frame - h->fenc->i_frame );
    int i_pan_dist = h->fenc->i_pan_dist[i_list];
    int16_t *pan = h->fenc->pan_mv[i_list];
    if( !i_pan_dist )
        return 0;
    /* The pan was found for the nearest ref, so scale the motion to that distance. */
    int i_diff = X264_MAX( abs( mv[0]*i_pan_dist - pan[0]*i_dist ), abs( mv[1]*i_pan_dist - pan[1]*i_dist ) ) / i_dist;
    /* 3 bits per qpel, but more in slow pans, as no motion at all is close to them. */
    int i_slope = X264_MAX( 3, 16 / X264_MAX3( abs( pan[0] ), abs( pan[1] ), 1 ) );
    return X264_MIN( i_diff*i_slope, x264_clip3( h->fenc->pan_evidence[h->mb.i_mb_xy], 0, COH_PAN_BITS ) );
}

/* Does the pan bring new material into this mb, so that at least a part of it isn't in the ref? */
static int coh_is_new( x264_t *h )
{
    int x = 64*h->mb.i_mb_x + h->fenc->pan_mv[0][0];
    int y = 64*h->mb.i_mb_y + h->fenc->pan_mv[0][1];
    return h->fenc->i_pan_dist[0] && (x < 0 || y < 0 || x > 64*(h->mb.i_mb_width-1) || y > 64*(h->mb.i_mb_height-1));
}

/* What the motion of the current mb costs the mb to the right, which inherits that of the top right corner, and the one below,
 * which inherits that of the bottom left one, and what it costs to differ from the pan. */
static int coh_neighbour_cost( x264_t *h, int i_lambda2 )
{
    int b_bipred = h->sh.i_type == SLICE_TYPE_B;
    int b_direct = IS_SKIP( h->mb.i_type ) || IS_DIRECT( h->mb.i_type );
    int i_cost = 0, i_pan_bits = 0;
    if( !h->param.analyse.b_coherent_me || h->sh.i_type == SLICE_TYPE_I )
        return 0;
    /* Outside of the ref its edge is repeated. That makes streaks in new material, which all of the next frames would inherit,
     * so there intra doesn't have to pay for the motion that it doesn't pass on. */
    if( h->sh.i_type == SLICE_TYPE_P && IS_INTRA( h->mb.i_type ) && coh_is_new( h ) )
        return 0;
    for( int b_below = 0; b_below < 2; b_below++ )
    {
        ALIGNED_ARRAY_32( pixel, pix,[2],[16*16] );
        int i_stride = h->mb.pic.i_stride[0];
        pixel *fenc = h->mb.pic.p_fenc_plane[0] + (b_below ? 16*i_stride : 16);
        int i_mb_xy = h->mb.i_mb_xy + (b_below ? h->mb.i_mb_stride : 1);
        /* The RD refinement of 16x16 motion only updates the first block of the cache. */
        int idx = x264_scan8[h->mb.i_partition == D_16x16 && !b_direct ? 0 : b_below ? 10 : 5];
        int i_pred = 0, ref[2];
        if( b_below ? i_mb_xy > h->sh.i_last_mb : h->mb.i_mb_x == h->mb.i_mb_width-1 )
            continue;

        /* It won't be more than what it takes to code it as intra: some bits for the header, and the residual, which the
         * lookahead has estimated at half resolution. That's also the cost if there's no motion to inherit.
         * Don't use the lambda of h->mb.i_qp, or the cost of the same motion would depend on the qp that qpRD tries. */
        int i_intra = h->fenc->i_intra_cost[i_mb_xy] << (BIT_DEPTH-8);
        int i_bits = 8 + 3*i_intra / (2*h->mb.i_lambda);
        if( !b_bipred || !h->mb.i_psy_rd )
            i_bits = X264_MIN( i_bits, COH_NEIGHBOUR_BITS );
        int i_ssd = ((int64_t)i_bits * i_lambda2 + 128) >> 8;
        for( int l = 0; l <= b_bipred && !IS_INTRA( h->mb.i_type ); l++ )
        {
            int16_t *mv = h->mb.cache.mv[l][idx];
            ref[l] = h->mb.cache.ref[l][idx];
            if( ref[l] < 0 )
                continue;
            i_pan_bits = X264_MAX( i_pan_bits, coh_pan_bits( h, l, ref[l], mv ) );
            /* With frame threads the ref is only complete up to mv_max_spel. */
            h->mc.mc_luma( pix[i_pred++], 16, h->mb.pic.p_fref[l][ref[l]], i_stride,
                           x264_clip3( mv[0] + 64*!b_below, h->mb.mv_min[0], h->mb.mv_max[0] ),
                           x264_clip3( mv[1] + 64*b_below, h->mb.mv_min[1], h->mb.mv_max_spel[1] ), 16, 16,
                           l ? x264_weight_none : h->sh.weight[ref[l]] );
        }
        if( i_pred == 2 )
            h->mc.avg[PIXEL_16x16]( pix[0], 16, pix[0], 16, pix[1], 16, h->mb.bipred_weight[ref[0]][ref[1]] );
        if( i_pred )
            i_ssd = X264_MIN( i_ssd, h->pixf.ssd[PIXEL_16x16]( fenc, i_stride, pix[0], 16 ) );
        /* Only a part of the mbs keep the motion that they inherit. A quarter gives the best results, or half with psy-RD, as the
         * mb itself costs more then, too. */
        i_cost += i_ssd >> (h->mb.i_psy_rd ? 1 : 2);
    }
    return i_cost + (((int64_t)i_pan_bits * i_lambda2 + 128) >> 8);
}

static int coh_rd_16x16( x264_t *h, x264_mb_analysis_t *a, int i_type, int b_psy )
{
    /* With frame threads, the next one may copy h->mb.i_psy_rd at any time. */
    int i_psy_rd_lambda = h->mb.i_psy_rd_lambda;
    if( !b_psy )
        h->mb.i_psy_rd_lambda = 0;
    h->mb.i_type = i_type;
    h->mb.i_partition = D_16x16;
    analyse_update_cache( h, a );
    int i_rd = rd_cost_mb( h, a->i_lambda2 );
    h->mb.i_psy_rd_lambda = i_psy_rd_lambda;
    return i_rd;
}

/* RD-check 16x16 motion, and keep it if it's better than the result of the motion search: that of the left and the top
 * neighbour (0, 1), that of the lookahead (2), and the pan in list0, in list1 and in both (3-5). */
static void coh_analyse_inter( x264_t *h, x264_mb_analysis_t *a )
{
    /* 1 is list0, 2 is list1, 3 is both. */
    static const uint8_t mb_type[2][4] = { { 0, P_L0 }, { 0, B_L0_L0, B_L1_L1, B_BI_BI } };
    int *p_rd[4] = { NULL, &a->l0.i_rd16x16, &a->l1.i_rd16x16, &a->i_rd16x16bi };
    int b_bipred = h->sh.i_type == SLICE_TYPE_B;
    int rd[4];
    if( !h->param.analyse.b_coherent_me )
        return;

    /* Compare without psy-RD, as that prefers motion that looks sharp to the right one. */
    for( int i = 1; i <= (b_bipred ? 3 : 1); i++ )
        rd[i] = h->mb.i_psy_rd && *p_rd[i] < COST_MAX ? coh_rd_16x16( h, a, mb_type[b_bipred][i], 0 ) : *p_rd[i];

    for( int i = 0; i < (b_bipred ? 6 : 4); i++ )
    {
        ALIGNED_ARRAY_8( int16_t, mv,[2],[2] );
        int ref[2] = { -1, -1 };
        for( int l = 0; l <= b_bipred; l++ )
        {
            int i_dist = abs( h->fref[l][0]->i_frame - h->fenc->i_frame );
            if( i < 2 )
            {
                int idx = X264_SCAN8_0 - (i ? 8 : 1);
                ref[l] = h->mb.cache.ref[l][idx];
                CP32( mv[l], h->mb.cache.mv[l][idx] );
            }
            else if( i == 2 && i_dist <= h->param.i_bframe+1 && h->fenc->lowres_mvs[l][i_dist-1][0][0] != 0x7fff )
            {
                ref[l] = 0;
                mv[l][0] = 2*h->fenc->lowres_mvs[l][i_dist-1][h->mb.i_mb_xy][0];
                mv[l][1] = 2*h->fenc->lowres_mvs[l][i_dist-1][h->mb.i_mb_xy][1];
            }
            else if( i > 2 && ((i-2) & (1 << l)) && h->fenc->i_pan_dist[l] == i_dist )
            {
                ref[l] = 0;
                CP32( mv[l], h->fenc->pan_mv[l] );
            }
        }
        int i_lists = (ref[0] >= 0) + 2*(ref[1] >= 0);
        if( !i_lists )
            continue;

        x264_me_t *me[2] = { i_lists == 3 ? &a->l0.bi16x16 : &a->l0.me16x16, i_lists == 3 ? &a->l1.bi16x16 : &a->l1.me16x16 };
        x264_me_t bak[2] = { *me[0], *me[1] };
        for( int l = 0; l < 2; l++ )
            if( ref[l] >= 0 )
            {
                LOAD_HPELS( me[l], h->mb.pic.p_fref[l][ref[l]], l, ref[l], 0, 0 );
                me[l]->weight = l ? x264_weight_none : h->sh.weight[ref[l]];
                for( int j = 0; j < 2; j++ )
                    me[l]->mv[j] = x264_clip3( mv[l][j], h->mb.mv_min_spel[j], h->mb.mv_max_spel[j] );
                x264_mb_predict_mv_16x16( h, l, ref[l], me[l]->mvp );
            }
        int i_type = mb_type[b_bipred][i_lists];
        int i_rd = coh_rd_16x16( h, a, i_type, 0 );
        if( i_rd < rd[i_lists] )
        {
            rd[i_lists] = i_rd;
            *p_rd[i_lists] = h->mb.i_psy_rd ? coh_rd_16x16( h, a, i_type, 1 ) : i_rd;
        }
        else
        {
            *me[0] = bak[0];
            *me[1] = bak[1];
        }
    }
}
