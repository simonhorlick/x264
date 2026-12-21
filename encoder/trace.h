/*****************************************************************************
 * trace.h: encoder decision trace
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

#ifndef X264_ENCODER_TRACE_H
#define X264_ENCODER_TRACE_H

/* --dump-trace writes a sidecar file describing what the encoder decided, for
 * a stream analyser. It never changes the bitstream.
 *
 * The file is little-endian. It starts with
 *     char     magic[8]       "X264TRC" and a version byte
 *     uint32_t mb_width, mb_height
 *     uint32_t options_len;   char options[options_len]
 * followed by chunks of
 *     char     tag[4];  uint32_t size;  uint8_t payload[size]
 * A reader skips tags it does not know.
 *
 * "FRAM", one per coded frame, in coding order:
 *     x264_trace_frame_t, then mb_width*mb_height x264_trace_mb_t.
 * "LOOK", after the FRAM of the same frame: what the lookahead knew about it.
 *     x264_trace_look_t, then mb_width*mb_height x264_trace_look_mb_t. */

#define X264_TRACE_VERSION 1

typedef struct
{
    int32_t i_frame;        /* display order */
    int32_t i_coded;        /* coding order */
    int32_t i_poc;
    uint8_t slice_type;     /* 'I', 'P' or 'B' */
    uint8_t nal_ref_idc;
    uint8_t b_idr;
    uint8_t reserved;
    int32_t i_size;         /* bytes, all NAL units of the frame */
    float   f_qp_avg;       /* mean macroblock QP */
    float   f_qp_avg_rc;    /* mean QP chosen by ratecontrol, before per-macroblock offsets */
} x264_trace_frame_t;

typedef struct
{
    int32_t i_frame;        /* display order */
    int16_t i_dist_l0;      /* frames back to the list 0 reference the lookahead used, 0 for intra */
    int16_t i_dist_l1;      /* frames forward to the list 1 reference, 0 unless a B-frame */
    int32_t i_cost_intra;   /* lookahead cost of the frame coded intra, -1 if unknown */
    int32_t i_cost;         /* lookahead cost with those references, -1 if unknown */
    uint8_t b_costs;        /* the per-macroblock costs are valid */
    uint8_t b_kept_as_ref;  /* f_qp_offset applies; otherwise f_qp_offset_aq does */
    uint8_t reserved[2];
} x264_trace_look_t;

typedef struct
{
    float    f_qp_offset_aq;    /* adaptive quantization alone */
    float    f_qp_offset;       /* adaptive quantization and MB-tree */
    uint16_t i_intra_cost;      /* lowres intra cost */
    uint16_t i_inter_cost;      /* lowres cost with the references above, lists used << 14 */
} x264_trace_look_mb_t;

typedef struct
{
    uint8_t type;               /* mb_class_e */
    uint8_t partition;          /* mb_partition_e */
    uint8_t sub_partition[4];   /* mb_partition_e, for P_8x8 and B_8x8 */
    uint8_t qp;
    uint8_t cbp;                /* luma | chroma << 4 */
    uint8_t transform8x8;
    uint8_t i16_mode;
    uint8_t chroma_mode;
    uint8_t reserved;
    int8_t  intra4x4[16];       /* per 4x4 block in coding order, -1 if not I_4x4 or I_8x8 */
    int8_t  ref[2][4];          /* per list and 8x8 block, -1 if unused */
    int16_t mv[2][16][2];       /* per list and 4x4 block in coding order, quarter pels */
    int32_t bits;               /* x264's own size estimate for the macroblock */
} x264_trace_mb_t;

#define x264_trace_open x264_template(trace_open)
int  x264_trace_open( x264_t *h );
#define x264_trace_frame_start x264_template(trace_frame_start)
int  x264_trace_frame_start( x264_t *h );
#define x264_trace_lookahead x264_template(trace_lookahead)
void x264_trace_lookahead( x264_t *h );
#define x264_trace_mb x264_template(trace_mb)
void x264_trace_mb( x264_t *h, int bits );
#define x264_trace_frame_end x264_template(trace_frame_end)
void x264_trace_frame_end( x264_t *h, int frame_size );

#endif
