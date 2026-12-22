# x264 stream analyser

Reads a raw H.264 stream (`.264`, Annex B) as written by x264 and accounts for
every bit in it: which macroblock it belongs to and which syntax element spent
it. With a trace from `x264 --dump-trace` it also shows what the encoder knew
when it made each decision.

There is a web page to explore streams with, and a command line for scripts.

Scope: progressive 8-bit 4:2:0, CABAC and CAVLC. Anything else is refused with
the reason.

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
    web/engine.ts     everything that runs in the worker, one per stream; client.ts talks to it
    web/app.ts        state and controls of the page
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
against the trace of one stream for a pair that does not.

Set `FFMPEG` to use a particular ffmpeg. The page itself has no automatic test.
