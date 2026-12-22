/*****************************************************************************
 * trace.c: encoder decision trace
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

#include "common/common.h"
#include "ratecontrol.h"

#include <math.h>

int x264_trace_open( x264_t *h )
{
    static const char magic[8] = { 'X', '2', '6', '4', 'T', 'R', 'C', X264_TRACE_VERSION };
    FILE *f = x264_fopen( h->param.psz_dump_trace, "wb" );
    if( !f )
    {
        x264_log( h, X264_LOG_ERROR, "dump_trace: can't write to %s\n", h->param.psz_dump_trace );
        return -1;
    }
    char *opts = x264_param2string( &h->param, 0 );
    uint32_t dims[3] = { h->mb.i_mb_width, h->mb.i_mb_height, opts ? strlen( opts ) : 0 };
    fwrite( magic, 1, 8, f );
    fwrite( dims, 4, 3, f );
    if( opts )
        fwrite( opts, 1, dims[2], f );
    x264_free( opts );
    fclose( f );
    return 0;
}

/* What is gathered while a frame is coded, in h->fdec->trace_mb. The arrays
 * of one element per macroblock follow it in this order. */
typedef struct
{
    x264_trace_slicetype_t slicetype;   /* first, for its int64_t */
    int32_t costs[(X264_BFRAME_MAX+2)*(X264_BFRAME_MAX+2)];
    x264_trace_look_t look;
    x264_trace_rate_t rate;
    char names[X264_TRACE_LAYERS][X264_TRACE_NAME];
} trace_t;

static x264_trace_mb_t *trace_mb( x264_t *h )
{
    return (x264_trace_mb_t*)((trace_t*)h->fdec->trace_mb + 1);
}

static x264_trace_look_mb_t *trace_look_mb( x264_t *h )
{
    return (x264_trace_look_mb_t*)(trace_mb( h ) + h->mb.i_mb_count);
}

static x264_trace_analysis_t *trace_analysis_mb( x264_t *h )
{
    return (x264_trace_analysis_t*)(trace_look_mb( h ) + h->mb.i_mb_count);
}

static float *trace_layer( x264_t *h, int layer )
{
    return (float*)(trace_analysis_mb( h ) + h->mb.i_mb_count) + layer * h->mb.i_mb_count;
}

/* Called before the frame's slices are coded, from a single thread. */
int x264_trace_frame_start( x264_t *h )
{
    if( !h->fdec->trace_mb )
    {
        h->fdec->trace_mb = x264_malloc( sizeof(trace_t) + h->mb.i_mb_count *
            (sizeof(x264_trace_mb_t) + sizeof(x264_trace_look_mb_t) + sizeof(x264_trace_analysis_t)
             + X264_TRACE_LAYERS * sizeof(float)) );
        if( !h->fdec->trace_mb )
            return -1;
    }
    memset( h->fdec->trace_mb, 0, sizeof(trace_t) );
    float *layers = trace_layer( h, 0 );
    for( int i = 0; i < X264_TRACE_LAYERS * h->mb.i_mb_count; i++ )
        layers[i] = NAN;
    return 0;
}

static void trace_slicetype( x264_t *h )
{
    x264_frame_t *fenc = h->fenc;
    trace_t *trace = h->fdec->trace_mb;
    x264_trace_slicetype_t *t = &trace->slicetype;
    int n = h->param.i_bframe + 2;

    t->i_frame = fenc->i_frame;
    t->i_type = fenc->i_type;
    t->i_forced_type = fenc->i_forced_type;
    t->b_scenecut_ruled_out = !fenc->b_scenecut;
    t->b_scenecut_tested = fenc->trace.b_scenecut_tested;
    t->i_scenecut_icost = fenc->trace.i_icost;
    t->i_scenecut_pcost = fenc->trace.i_pcost;
    t->f_scenecut_bias = fenc->trace.f_scenecut_bias;
    t->i_gop_size = fenc->trace.i_gop_size;
    t->i_bframes = IS_X264_TYPE_B( fenc->i_type ) ? 0 : fenc->i_bframes;
    t->i_cost_p = fenc->trace.i_cost_p;
    t->i_cost_b = fenc->trace.i_cost_b;
    t->i_plan_pos = fenc->trace.i_plan_pos;
    memcpy( t->plan, fenc->trace.plan, sizeof(t->plan) );
    t->n = n;
    for( int i = 0; i < n; i++ )
        for( int j = 0; j < n; j++ )
            trace->costs[i*n+j] = h->frames.b_have_lowres ? fenc->i_cost_est[i][j] : -1;
}

/* Copy what the lookahead left on the input frame. Called once the frame's
 * references and ratecontrol are set up and before its slices are coded; the
 * input frame is recycled before the trace is written. */
void x264_trace_lookahead( x264_t *h )
{
    x264_frame_t *fenc = h->fenc;
    x264_trace_look_t *look = &((trace_t*)h->fdec->trace_mb)->look;
    x264_trace_look_mb_t *mb = trace_look_mb( h );
    int b_offsets = h->param.rc.i_aq_mode || h->param.rc.b_mb_tree;
    int b = 0, p1 = 0;

    if( fenc->i_type == X264_TYPE_P )
        p1 = b = fenc->i_bframes + 1;
    else if( !IS_X264_TYPE_I( fenc->i_type ) )
    {
        p1 = (h->fref_nearest[1]->i_poc - h->fref_nearest[0]->i_poc)/2;
        b  = (fenc->i_poc - h->fref_nearest[0]->i_poc)/2;
    }
    int b_costs = h->frames.b_have_lowres && b >= 0 && p1 >= b && p1 <= h->param.i_bframe + 1
                  && fenc->i_cost_est[b][p1-b] >= 0 && fenc->lowres_costs[b][p1-b];

    int b_propagate = h->param.rc.b_mb_tree && !h->param.rc.b_stat_read && h->fdec->b_kept_as_ref;
    int16_t (*mvs[2])[2] = { b_costs && b > 0 ? fenc->lowres_mvs[0][b-1] : NULL,
                             b_costs && p1 > b ? fenc->lowres_mvs[1][p1-b-1] : NULL };

    trace_slicetype( h );
    x264_ratecontrol_trace( h, &((trace_t*)h->fdec->trace_mb)->rate, 0 );

    look->i_frame = fenc->i_frame;
    look->i_dist_l0 = b;
    look->i_dist_l1 = p1 - b;
    look->i_cost_intra = h->frames.b_have_lowres ? fenc->i_cost_est[0][0] : -1;
    look->i_cost = b_costs ? fenc->i_cost_est[b][p1-b] : -1;
    look->b_costs = b_costs;
    look->b_kept_as_ref = h->fdec->b_kept_as_ref;
    for( int i = 0; i < h->mb.i_mb_count; i++ )
    {
        mb[i].f_qp_offset_aq = b_offsets ? fenc->f_qp_offset_aq[i] : 0;
        mb[i].f_qp_offset = b_offsets ? fenc->f_qp_offset[i] : 0;
        mb[i].i_intra_cost = b_costs ? fenc->i_intra_cost[i] : 0;
        mb[i].i_inter_cost = b_costs ? fenc->lowres_costs[b][p1-b][i] : 0;
        mb[i].i_propagate_cost = b_propagate ? fenc->i_propagate_cost[i] : 0;
        mb[i].i_inv_qscale = b_offsets && fenc->i_inv_qscale_factor ? fenc->i_inv_qscale_factor[i] : 256;
        for( int l = 0; l < 2; l++ )
            if( mvs[l] && mvs[l][0][0] != 0x7fff )
                CP32( mb[i].mv[l], mvs[l][i] );
            else
                M32( mb[i].mv[l] ) = 0;
    }
}

/* Called as each macroblock's analysis starts. */
void x264_trace_analysis_start( x264_t *h, int i_lambda, int i_lambda2 )
{
    x264_trace_analysis_t *t = x264_trace_analysis( h );
    memset( t, 0, sizeof(*t) );
    memset( t->cost, -1, sizeof(t->cost) );
    memset( t->best_inter, -1, sizeof(t->best_inter) );
    t->i_lambda = i_lambda;
    t->i_lambda2 = i_lambda2;
}

x264_trace_analysis_t *x264_trace_analysis( x264_t *h )
{
    return trace_analysis_mb( h ) + h->mb.i_mb_xy;
}

void x264_trace_value( x264_t *h, int layer, const char *name, float value )
{
    if( !h->param.psz_dump_trace || layer < 0 || layer >= X264_TRACE_LAYERS )
        return;
    /* Slice threads may all write the name, but they write the same one. */
    strncpy( ((trace_t*)h->fdec->trace_mb)->names[layer], name, X264_TRACE_NAME - 1 );
    trace_layer( h, layer )[h->mb.i_mb_xy] = value;
}

/* Record the macroblock just coded. A macroblock that is coded again, after a
 * VBV or slice size rollback, overwrites its earlier record. */
void x264_trace_mb( x264_t *h, int bits )
{
    int mb_xy = h->mb.i_mb_xy;
    int i_type = h->mb.i_type;
    x264_trace_mb_t *t = trace_mb( h ) + mb_xy;
    x264_trace_analysis_t *a = trace_analysis_mb( h ) + mb_xy;

    memset( t, 0, sizeof(*t) );
    memset( t->intra4x4, -1, sizeof(t->intra4x4) );
    memset( t->ref, -1, sizeof(t->ref) );
    t->type = i_type;
    t->partition = h->mb.i_partition;
    for( int i = 0; i < 4; i++ )
        t->sub_partition[i] = h->mb.i_sub_partition[i];
    t->qp = h->mb.qp[mb_xy];
    t->cbp = h->mb.cbp[mb_xy] & 0x3f;
    t->transform8x8 = h->mb.mb_transform_size[mb_xy];
    t->bits = bits;
    a->ssd[0] = h->pixf.ssd[PIXEL_16x16]( h->mb.pic.p_fenc[0], FENC_STRIDE, h->mb.pic.p_fdec[0], FDEC_STRIDE );
    if( CHROMA_FORMAT )
    {
        int size = CHROMA444 ? PIXEL_16x16 : h->luma2chroma_pixel[PIXEL_16x16];
        for( int p = 1; p < 3; p++ )
            a->ssd[1] += h->pixf.ssd[size]( h->mb.pic.p_fenc[p], FENC_STRIDE, h->mb.pic.p_fdec[p], FDEC_STRIDE );
    }

    if( IS_INTRA( i_type ) )
    {
        if( i_type == I_16x16 )
            t->i16_mode = x264_mb_pred_mode16x16_fix[h->mb.i_intra16x16_pred_mode];
        if( i_type != I_PCM )
            t->chroma_mode = x264_mb_chroma_pred_mode_fix[h->mb.i_chroma_pred_mode];
        if( i_type == I_4x4 || i_type == I_8x8 )
            for( int i = 0; i < 16; i++ )
                t->intra4x4[i] = x264_mb_pred_mode4x4_fix( h->mb.cache.intra4x4_pred_mode[x264_scan8[i]] );
    }
    else
        for( int l = 0; l <= (h->sh.i_type == SLICE_TYPE_B); l++ )
        {
            for( int i = 0; i < 4; i++ )
                t->ref[l][i] = h->mb.cache.ref[l][x264_scan8[i*4]];
            for( int i = 0; i < 16; i++ )
                if( t->ref[l][i>>2] >= 0 )
                    CP32( t->mv[l][i], h->mb.cache.mv[l][x264_scan8[i]] );
        }
}

static void trace_chunk( FILE *f, const char *tag, const void *head, uint32_t head_size, const void *body, uint32_t body_size )
{
    uint32_t size = head_size + body_size;
    fwrite( tag, 1, 4, f );
    fwrite( &size, 4, 1, f );
    fwrite( head, 1, head_size, f );
    fwrite( body, 1, body_size, f );
}

/* Called once per frame, in coding order, from the thread that owns the API. */
void x264_trace_frame_end( x264_t *h, int frame_size )
{
    FILE *f = x264_fopen( h->param.psz_dump_trace, "ab" );
    if( !f )
        return;
    x264_trace_frame_t fr =
    {
        .i_frame = h->fdec->i_frame,
        .i_coded = h->i_frame,
        .i_poc = h->fdec->i_poc,
        .slice_type = h->sh.i_type == SLICE_TYPE_I ? 'I' : h->sh.i_type == SLICE_TYPE_P ? 'P' : 'B',
        .nal_ref_idc = h->i_nal_ref_idc,
        .b_idr = h->i_nal_type == NAL_SLICE_IDR,
        .i_size = frame_size,
        .f_qp_avg = h->fdec->f_qp_avg_aq,
        .f_qp_avg_rc = h->fdec->f_qp_avg_rc,
    };
    trace_t *t = h->fdec->trace_mb;
    int n = h->mb.i_mb_count;
    x264_ratecontrol_trace( h, &t->rate, 1 );
    trace_chunk( f, "FRAM", &fr, sizeof(fr), trace_mb( h ), n * sizeof(x264_trace_mb_t) );
    trace_chunk( f, "LOOK", &t->look, sizeof(t->look), trace_look_mb( h ), n * sizeof(x264_trace_look_mb_t) );
    trace_chunk( f, "ANLS", "", 0, trace_analysis_mb( h ), n * sizeof(x264_trace_analysis_t) );
    trace_chunk( f, "RATE", &t->rate, sizeof(t->rate), "", 0 );
    trace_chunk( f, "SLTY", &t->slicetype, sizeof(t->slicetype), t->costs, t->slicetype.n * t->slicetype.n * sizeof(int32_t) );
    for( int i = 0; i < X264_TRACE_LAYERS; i++ )
        if( t->names[i][0] )
            trace_chunk( f, "USER", t->names[i], X264_TRACE_NAME, trace_layer( h, i ), n * sizeof(float) );
    fclose( f );
}
