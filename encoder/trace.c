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
#include "trace.h"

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

/* Called before the frame's slices are coded, from a single thread. */
int x264_trace_frame_start( x264_t *h )
{
    if( !h->fdec->trace_mb )
    {
        h->fdec->trace_mb = x264_malloc( h->mb.i_mb_count * (sizeof(x264_trace_mb_t) + sizeof(x264_trace_look_mb_t))
                                         + sizeof(x264_trace_look_t) );
        if( !h->fdec->trace_mb )
            return -1;
    }
    return 0;
}

static x264_trace_look_t *trace_look( x264_t *h )
{
    return (x264_trace_look_t*)((x264_trace_mb_t*)h->fdec->trace_mb + h->mb.i_mb_count);
}

/* Copy what the lookahead left on the input frame. Called once the frame's
 * references and ratecontrol are set up and before its slices are coded; the
 * input frame is recycled before the trace is written. */
void x264_trace_lookahead( x264_t *h )
{
    x264_frame_t *fenc = h->fenc;
    x264_trace_look_t *look = trace_look( h );
    x264_trace_look_mb_t *mb = (x264_trace_look_mb_t*)(look + 1);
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

    memset( look, 0, sizeof(*look) );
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
    }
}

/* Record the macroblock just coded. A macroblock that is coded again, after a
 * VBV or slice size rollback, overwrites its earlier record. */
void x264_trace_mb( x264_t *h, int bits )
{
    int mb_xy = h->mb.i_mb_xy;
    int i_type = h->mb.i_type;
    x264_trace_mb_t *t = (x264_trace_mb_t*)h->fdec->trace_mb + mb_xy;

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
    uint32_t size = sizeof(fr) + h->mb.i_mb_count * sizeof(x264_trace_mb_t);
    fwrite( "FRAM", 1, 4, f );
    fwrite( &size, 4, 1, f );
    fwrite( &fr, sizeof(fr), 1, f );
    fwrite( h->fdec->trace_mb, sizeof(x264_trace_mb_t), h->mb.i_mb_count, f );
    size = sizeof(x264_trace_look_t) + h->mb.i_mb_count * sizeof(x264_trace_look_mb_t);
    fwrite( "LOOK", 1, 4, f );
    fwrite( &size, 4, 1, f );
    fwrite( trace_look( h ), 1, size, f );
    fclose( f );
}
