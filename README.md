# png-squeeze — a lossless PNG recompressor

Entry for make.fun's **png-squeeze-01-run-20261127** ("Squeeze screenshots into the smallest PNG").

`main.ts` (Node 22, standard library only) reads each stored 1280x720 RGBA screenshot from
`/input/<id>/image.png` and writes the same pixels back as the smallest PNG it can, to
`/output/<id>/image.png`:

1. **Decode** the stored PNG with its own decoder.
2. **Reduce the colour form** losslessly: palette (colour type 3, frequency and
   nearest-neighbour-chain orderings) when the image holds at most 256 colours, grey (0),
   grey+alpha (4), RGB (2) when fully opaque, tRNS keying when exactly one colour is
   transparent, else RGBA (6).
3. **Filter** every form six ways (fixed None/Sub/Up, per-row MSAD, per-row fewest-distinct-
   pairs, all-Paeth) and screen the streams with zlib level 6.
4. **Compress** the winning stream with an optimal-parse deflate written for this entry
   (hash-chain LZ77 with matches kept in three distance classes, package-merge Huffman,
   shortest-path parsing against true bit costs), and keep it only if it beats zlib level 9.

Everything is deterministic: fixed candidate order and tie-breaks, no clock, no randomness —
two runs produce byte-identical output. On the kit's practice set it scores about 728,000 of
1,000,000, against the house fixed-paeth baseline's roughly 420,000 (the qualification bar).
