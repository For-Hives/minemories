package dev.minemories.core;

/**
 * The GLB limits the API and the viewer enforce (`packages/api-contract/src/glb*.ts`), checked
 * before a capture is written: a file over any of them is refused at upload (HTTP 400) and cannot
 * be opened online, so it is never written. A test in `scripts/mod` keeps these values equal to the
 * contract's.
 *
 * <p>A capture of a very varied area (thousands of different block textures) reaches them: about
 * 3,300 different materials fill the 16,384 buffer views first, each one taking a primitive, four
 * accessors, four or five views and about 1.2 KB of JSON. A very large area reaches the geometry
 * limits instead, at about 1.7 million quads.
 */
public final class GlbLimits {
  /** {@code MAX_GLB_JSON_BYTES}. */
  public static final int JSON_BYTES = 4 * 1024 * 1024;

  /** {@code MAX_GLB_IMAGES}. */
  public static final int IMAGES = 4096;

  /** {@code MAX_GLB_TEXTURES}. */
  public static final int TEXTURES = 4096;

  /** {@code MAX_GLB_PRIMITIVES}. */
  public static final int PRIMITIVES = 4096;

  /** {@code MAX_GLB_NODES}. */
  public static final int NODES = 4096;

  /**
   * {@code MAX_GLB_ENTRIES}: the most entries of any top-level array (materials, accessors, buffer
   * views).
   */
  public static final int ENTRIES = 16_384;

  /** {@code MAX_GLB_ACCESSOR_ELEMENTS}: the counts of every accessor, added up. */
  public static final int ACCESSOR_ELEMENTS = 32_000_000;

  /** {@code MAX_GLB_DRAW_ELEMENTS}: the indices drawn by every primitive, added up. */
  public static final int DRAW_ELEMENTS = 32_000_000;

  /**
   * {@code MAX_GLB_GEOMETRY_BYTES}: every accessor component counted as a 32-bit float, whatever
   * its stored width. A quantized capture reaches it long before its file is that large: a quad
   * stored in about 88 bytes counts for 152 here, so files of 150 MB and more were refused by the
   * API after a complete upload.
   */
  public static final int GEOMETRY_BYTES = 256 * 1024 * 1024;

  private GlbLimits() {}

  /** Throws {@link GlbLimitException} naming the first limit the counted GLB is over, if any. */
  public static void check(
      long jsonBytes,
      int images,
      int textures,
      int materials,
      int primitives,
      int nodes,
      int accessors,
      int bufferViews)
      throws GlbLimitException {
    over("json-bytes", jsonBytes, JSON_BYTES);
    over("images", images, IMAGES);
    over("textures", textures, TEXTURES);
    over("materials", materials, ENTRIES);
    over("primitives", primitives, PRIMITIVES);
    over("nodes", nodes, NODES);
    over("accessors", accessors, ENTRIES);
    over("buffer-views", bufferViews, ENTRIES);
  }

  /**
   * The limits on the amount of geometry. Every primitive has a position, a normal (three
   * components each) and a texture coordinate (two) per vertex, and one index accessor.
   */
  public static void checkGeometry(long vertices, long indices) throws GlbLimitException {
    over("draw-elements", indices, DRAW_ELEMENTS);
    over("accessor-elements", vertices * 3 + indices, ACCESSOR_ELEMENTS);
    over("geometry-bytes", (vertices * 8 + indices) * 4, GEOMETRY_BYTES);
  }

  private static void over(String limit, long value, long maximum) throws GlbLimitException {
    if (value > maximum) throw new GlbLimitException(limit, value, maximum);
  }
}
