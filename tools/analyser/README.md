# x264 stream analyser

Reads a raw H.264 stream (`.264`, Annex B) as written by x264 and accounts for
every bit in it: which macroblock it belongs to and which syntax element spent
it. With a trace from `x264 --dump-trace` it also shows what the encoder knew
when it made each decision.

There is a web page to explore streams with, and a command line for scripts.

Scope: progressive 4:2:0 at 8 or 10 bits, CABAC and CAVLC. Anything else is
refused with the reason.

## The page

Needs [Deno](https://deno.com). From this directory:

    deno task web a.264 b.264 a.x264t input.y4m    # serve it on this machine with files open
    deno task build                                # or write it to dist/analyser.html

The built page is one file that works from disk: open it and drop files on it.
Everything is decoded in the browser and nothing is uploaded.

- One `.264` file is enough. A trace adds what x264 knew, a `.y4m` source adds
  the error against it, and a second stream turns on comparison.
- The timeline shows the bits of each frame by kind. Below it goes QP, skipped
  blocks, PSNR, lookahead cost, VBV fill or the share of blocks that differ.
- The picture can be the output, the prediction, the residual, the source or
  the error, coloured by any per-block figure, trace layers included.
- Point at a block for each of its syntax elements with its cost, the blocks it
  was predicted from, its residual, and the cost of the modes x264 tried. Click
  to pin it.
- With two streams, blocks that agree are dimmed, `N` goes to the next block
  that differs, `X` flips between the two, and B - A colours by the change.

Blocks are compared by what was decided, not how it was coded: a reference is
the frame it shows and not its index, so CABAC and CAVLC streams can be compared.
A block that differs only in a vector it inherits from its neighbours is
listed apart, as a consequence and not a decision.

### 10-bit streams

A stream made with `--output-depth 10` works like any other, and can be compared
with an 8-bit one: `--b "--output-depth 10"` does that over many clips.

- QPs are the stream's, from -12 to 51, so that a QP means the same step at any
  depth. x264's `--qp` counts from 0 at any depth: at 10 bits, `--qp 38` shows as
  26. `--crf` is on the stream's scale.
- Errors and differences between pictures are shown in steps of 8 bits. The costs
  and errors in the details of a decision are x264's own numbers, in steps of the
  stream's depth, so do not compare those between depths.
- The source can have more or fewer bits than the stream. It is converted the way
  x264 does it, dithering included, so PSNR is against what x264 encoded.

## Many clips

To see whether a change helps in general, encode a set of clips with it and
without it, and open the results:

    deno task clips -o out --b "--me umh"               # defaults against --me umh
    deno task clips -o out --x264 ../old/x264 --x264-b ../../x264 --b ""
    deno task clips -o out --a "--preset slow" --only foreman,mobcal
    deno task web out

Each clip is encoded at four CRFs (`--crf`, `--qp` or `--bitrate` for others),
the first 1000 frames of it unless `--frames` says otherwise (`--frames 60` for a
quick look, `--frames 0` for the whole clip), with one thread so that the
decisions do not depend on timing. Clips are the `.y4m` files and directories
named, or else those in `/mnt/pool/testclips`. What cannot be analysed is left
out and listed with the reason. A run can be stopped and started again, or given
more clips later: what is there and was made the same way is kept. Changing
`--frames` encodes all but the shortest clips again.
`deno task clips --help` lists all options.

The page then opens on an overview: BD-rate on luma PSNR and SSIM, size, quality,
blocks decided differently and time, over all clips, by picture size and by clip,
and which kinds of bits the change came from. Click a clip to open its streams,
traces and source in the page described above, and "All clips" or the browser's
back button to return. With one configuration it shows sizes and quality instead.

PSNR and SSIM do not reward the detail that psy-RD keeps, and psy-RD is on by
default. To judge a change by them, also run it with `--tune psnr` or
`--tune ssim` in both `--a` and `--b`: the result can have the other sign.

Every clip counts the same in the means. BD-rate is the change in bits at equal
quality, from curves through all rates (piecewise cubic, as usual). PSNR and SSIM
are x264's own means over the frames. x264 measures B-frames that nothing refers
to before deblocking, so for those the page of a clip, which measures what a
decoder shows, can differ by a few hundredths of a dB. Take the times as rough,
since clips are encoded side by side with tracing on.

Traces are most of what is stored: about 3 GB for 1000 frames of a 1080p clip
with two configurations at four rates. `--no-trace` leaves them out. The page
unpacks the traces of the clip it shows, to about 2.6 GB each at 1080p and 11 GB
at 4K for 1000 frames, which the browser has to find room for on its disk.

## Command line

    deno task analyse stream.264                        # one line per frame, bits by category
    deno task analyse stream.264 --mb 12:5,7            # every syntax element of one macroblock
    deno task analyse stream.264 --trace stream.x264t   # also check against the encoder's record
    deno task analyse stream.264 --json out.json
    deno task diff a.264 b.264 --source input.y4m       # where two encodes differ, and what it cost

## Traces

To get a trace, encode with the x264 built from this tree:

    ./x264 --dump-trace stream.x264t -o stream.264 input.y4m

Tracing never changes the stream.

## How the bits are counted

CAVLC streams use bit positions. In CABAC streams each bin is charged
`log2(range before / sub-range chosen)`, and bypass bins one bit. Those costs
sum to the length of the arithmetic code plus a constant 9 - log2(255) bits
per slice, so for every frame

    start codes + headers + macroblocks + termination + trailing bits + emulation prevention = bytes * 8

must hold to within rounding error. The analyser reports the difference as
the ledger residue; anything but zero is a parser bug.

## Layout

    src/tables.ts     entropy tables, generated from x264's own (scripts/gen_tables.c)
    src/cabac.ts      CABAC decoder that prices each bin
    src/slicedata.ts  macroblock layer for both entropy coders, vector prediction, the ledger
    src/stream.ts     NAL units to pictures, reference lists, per-frame decode
    src/recon.ts      prediction, residual and deblocking: the decoded samples and the steps to them
    src/trace.ts      reader for the --dump-trace sidecar
    src/y4m.ts        reader for the source clip
    src/blocks.ts     the motion blocks of a macroblock
    src/diff.ts       comparison of two streams
    src/summary.ts    bits of a frame by kind
    src/cli.ts        command line, cli_diff.ts for two streams
    src/clips.ts      results over many clips and the figures drawn from them
    src/cli_clips.ts  encodes the clips; clips_worker.ts does one at one rate
    web/engine.ts     everything that runs in the worker, one per stream; client.ts talks to it
    web/app.ts        state and controls of the page
    web/clips.ts      the overview of all clips
    web/paint.ts      the picture; layers.ts has the figures it can be coloured by
    web/timeline.ts   the chart; panels.ts the text beside the picture
    web/serve.ts      local server
    scripts/build.ts  bundles the page
    test/run.ts       encodes a matrix of settings and checks every macroblock

The trace format is described in `encoder/trace.h`. Besides the final decisions
it holds the lookahead's costs and vectors, MB-tree and AQ offsets, the SATD and
rate-distortion cost of every mode x264 tried, ratecontrol state, and how each
frame got its type.

To look at a number of your own, call this anywhere in macroblock analysis:

    x264_trace_value( h, 1, "my experiment", value );

It becomes a layer of the trace, one value per macroblock.

## Tests

    deno task test                  # all CIF clips in $X264_CLIPS (default ~/x264-clips)
    ONLY=cavlc deno task test       # cases whose name contains "cavlc"
    FRAMES=100 deno task test clip.y4m

For every frame of every encode the test checks that the ledger closes, that
each slice ends on its stop bit, and that macroblock types, partitions, QPs,
CBPs, intra modes, reference indices and vectors equal the encoder's record.
The reconstructed samples must equal what ffmpeg decodes, and their error against
the source must equal x264's. MB-tree offsets must follow from the traced costs,
and the stream must be byte-identical with and without tracing. Comparison is
checked on streams that decide the same with different entropy coders, and
against the trace of one stream for a pair that does not. A run over two clips
is checked against the streams it wrote. All of this is done at 8 and at 10 bits,
from sources of either depth.

Set `FFMPEG` to use a particular ffmpeg. Of the page only the overview's
content is tested, and that the bundler accepts it.
