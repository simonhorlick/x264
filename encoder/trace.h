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
 * The others follow the FRAM of the frame they describe.
 * "LOOK": what the lookahead knew about each macroblock.
 *     x264_trace_look_t, then mb_width*mb_height x264_trace_look_mb_t.
 * "ANLS": the costs each macroblock's mode was chosen on, and its distortion.
 *     mb_width*mb_height x264_trace_analysis_t.
 * "RATE": x264_trace_rate_t, ratecontrol's inputs and result.
 * "SLTY": x264_trace_slicetype_t, how the frame got its type, then n*n int32_t:
 *     the lookahead cost of the frame predicted from i frames back and j frames
 *     forward at [i*n+j], -1 where it was never computed. [0] is intra.
 * "USER": char name[X264_TRACE_NAME], then mb_width*mb_height float, NaN where
 *     unset. One for each layer x264_trace_value filled in this frame. */

#define X264_TRACE_VERSION 2
#define X264_TRACE_NAME 32
#define X264_TRACE_LAYERS 8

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
    uint16_t i_propagate_cost;  /* what later frames are estimated to inherit, before scaling by
                                 * frame duration; 0 without MB-tree or if not a reference */
    uint16_t i_inv_qscale;      /* AQ's scaling of i_intra_cost, 8 fractional bits */
    int16_t  mv[2][2];          /* lowres vectors to the references above, quarter pels at half size */
} x264_trace_look_mb_t;

enum
{
    TRACE_SKIP, TRACE_DIRECT, TRACE_L0_16x16, TRACE_L1_16x16, TRACE_BI_16x16, TRACE_16x8, TRACE_8x16, TRACE_8x8,
    TRACE_I16x16, TRACE_I8x8, TRACE_I4x4, TRACE_PCM, TRACE_COSTS
};

typedef struct
{
    uint8_t stages;             /* which of the two rows of costs were filled in; none if the
                                 * macroblock was skipped before comparing anything */
    uint8_t b_masked;           /* intra refresh coded it inter first, then intra with that result
                                 * as the source; ssd is against that too */
    uint8_t reserved[2];
    int32_t i_lambda;           /* weight of a bit in row 0 */
    int32_t i_lambda2;          /* weight of a bit in row 1, 8 fractional bits */
    int32_t cost[2][TRACE_COSTS]; /* row 0 SATD plus bits, row 1 SSD plus bits (with psy-rd's terms);
                                 * -1 if not tried or given up on */
    int32_t best_inter[2];      /* the inter cost that intra had to beat, after refinement */
    int32_t ssd[2];             /* luma and chroma error, before deblocking */
} x264_trace_analysis_t;

typedef struct
{
    int32_t i_frame;            /* display order */
    uint8_t b_abr;              /* CRF or ABR, else constant QP or 2-pass */
    uint8_t b_2pass;
    uint8_t b_vbv;
    uint8_t reserved;
    float   f_qp;               /* QP the frame started at */
    float   f_qp_novbv;         /* QP it would have had without VBV */
    float   f_rate_factor;      /* CRF asked for, 0 otherwise */
    float   f_crf_avg;          /* CRF that came out */
    float   f_blurred_complexity; /* recent complexity, what qcomp works on */
    float   f_rceq;             /* that complexity after qcomp */
    int32_t i_satd;             /* complexity of this frame */
    /* The rest is in bits, and 0 without VBV. */
    float   f_buffer_size;
    float   f_buffer_rate;      /* added per frame */
    float   f_buffer_before;
    float   f_buffer_after;
    float   f_size_planned;
    float   f_size_maximum;
    float   f_size_estimated;
} x264_trace_rate_t;

typedef struct
{
    int32_t i_frame;            /* display order */
    uint8_t i_type;             /* as in x264.h */
    uint8_t i_forced_type;
    uint8_t b_scenecut_tested;  /* the next five are valid */
    uint8_t b_scenecut_ruled_out; /* the frames on both sides of it are alike, so a flash at most */
    int32_t i_scenecut_icost;   /* a scenecut if pcost >= (1 - bias) * icost */
    int32_t i_scenecut_pcost;
    float   f_scenecut_bias;
    int32_t i_gop_size;         /* frames since the last keyframe */
    int32_t i_bframes;          /* B-frames before this one, for non-B-frames */
    int64_t i_cost_p;           /* b-adapt 1: cost of making this frame P, 0 if not compared */
    int64_t i_cost_b;           /* and B */
    int32_t i_plan_pos;         /* where this frame is in plan */
    char    plan[64];           /* IiPBb: types the lookahead expected from here on */
    int32_t n;                  /* size of the cost matrix that follows */
} x264_trace_slicetype_t;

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
#define x264_trace_analysis_start x264_template(trace_analysis_start)
void x264_trace_analysis_start( x264_t *h, int i_lambda, int i_lambda2 );
#define x264_trace_analysis x264_template(trace_analysis)
x264_trace_analysis_t *x264_trace_analysis( x264_t *h );
/* Attach a number to the current macroblock, for the analyser to draw. For
 * experiments: pick a free layer below X264_TRACE_LAYERS and name it. Does
 * nothing without --dump-trace. */
#define x264_trace_value x264_template(trace_value)
void x264_trace_value( x264_t *h, int layer, const char *name, float value );
#define x264_trace_mb x264_template(trace_mb)
void x264_trace_mb( x264_t *h, int bits );
#define x264_trace_frame_end x264_template(trace_frame_end)
void x264_trace_frame_end( x264_t *h, int frame_size );

#endif
