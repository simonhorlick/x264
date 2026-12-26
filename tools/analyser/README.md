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
- Mean QP and PSNR in the Stream tab say over how many frames they are until all have been gone through.
- Point at a block for each of its syntax elements with its cost, the blocks it
  was predicted from, its residual, and the cost of the modes x264 tried. Click
  to pin it.
- Partitions, block types and vectors can be drawn on top.
- With two streams, "Differences" dims the blocks that agree, `N` goes to the
  next block that differs, and `X` flips between the two.
- With a source, a button next to those of the streams shows it, to compare by eye.
- "Play" shows motion in real time, or slower. The browser's own player does the
  decoding. The streams and the source run in step and can be swapped for one
  another on the way. Pausing brings back everything about the frame it stops at.
  The source is played from a lightly compressed copy that the server makes with
  ffmpeg, and keeps in `~/.cache/x264-analyser`, up to 4 GB. If the ffmpeg on the
  path is not the right one, `$FFMPEG` can name another.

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

The page then opens on an overview: PSNR over bitrate as a graph for each clip, PSNR at the same bitrate, BD-rate on luma PSNR and SSIM, size, quality,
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

## Two directories of encodes

Encodes made in some other way are compared by naming the two directories they are in:

    deno task web ../../../x264-master ../../../x264-skip-fix
    deno task web --source ~/x264-clips old new        # sources from elsewhere than /mnt/pool/testclips

This opens on the same overview, A being the first directory. Point at a graph to read it off. The first table has the difference in luma PSNR at
the same bitrate for every clip and rate, also as text to paste into a commit message. Clips open as above.

The names of the streams say what belongs together: each has to contain the name of its source without `.y4m`, and
should contain the rate as in `crf23`, `qp30` or `bitrate500`. Other words are optional. They tell apart several
encodes of a clip at the same rate, say of two presets, and those before the name of the clip may differ between the
directories: `foreman_cif-crf23-slow.264` goes with `new_foreman_cif-crf23-slow.264`. Without a rate in the name,
the one x264 left in the stream is used. The name comes first, so an encode at CRF 22.7 that is to match the size of
another at CRF 23 is called `crf23` like that. What found no partner or cannot be read is listed with the reason.

At which bitrate PSNR is compared: the CRFs of a clip give a curve of PSNR over bitrate for each directory. For each
rate, B's curve is read at A's bitrate. If B has no encode that large or small, A's curve is read at B's bitrate. That
takes two rates or more. A clip with one rate only gets the plain difference, marked ≈, if the sizes are within 2%.

PSNR and SSIM are measured against the source from what a decoder shows. That takes some seconds for a pair of CIF
streams and a minute or two for 100 frames at 4K. It goes on in the background while the page shows what is there, and
is done only once: the figures are kept in `~/.cache/x264-analyser`. The directories are looked at again whenever the page is loaded, so they
can still be filled. Nothing is written to them. `--jobs` sets how many pairs are measured at a time.

With results or directories open, the server also compares each frame of an open clip with its source and sends only
the figures, so that the source need not go over the network. The page fetches single frames of it, when something is shown that
needs them: the source, the error against it, or the details of a block.

The page is served to this machine only. For others, name the address to listen at with `--host`.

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
    src/dirs.ts       pairs up two directories of encodes; dirs_worker.ts measures one pair
    src/measure.ts    bits, differences, PSNR and SSIM of whole streams
    web/engine.ts     everything that runs in the worker, one per stream; client.ts talks to it
    web/app.ts        state and controls of the page
    web/clips.ts      the overview of all clips; graph.ts draws PSNR over bitrate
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
is checked against the streams it wrote, and what is measured in two directories
against what x264 said about its encodes. All of this is done at 8 and at 10 bits,
from sources of either depth.

Set `FFMPEG` to use a particular ffmpeg. Of the page only the overview's
content is tested, and that the bundler accepts it.
