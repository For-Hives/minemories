package dev.minemories.core;

import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.util.Objects;

/**
 * What tells a scratch file or directory from another one put in its place.
 *
 * <p>Unix file systems give a file key (device and inode). Windows never does: {@code
 * BasicFileAttributes.fileKey()} is always {@code null} there, so requiring one refused every
 * spooled capture on Windows. The fallback is the creation time and the kind of entry, which a
 * replacement changes on NTFS, FAT and SMB shares. It is weaker than a file key (NTFS can hand the
 * old creation time to a file recreated under the same name within seconds), which is why the
 * scratch directory is also private, locked and named at random.
 */
public final class FileIdentity {
  private FileIdentity() {}

  /** Never {@code null}; equal for two reads of the same, unreplaced entry. */
  public static Object of(BasicFileAttributes attributes) {
    Objects.requireNonNull(attributes, "attributes");
    Object key = attributes.fileKey();
    if (key != null) return key;
    return new Created(attributes.creationTime(), attributes.isDirectory());
  }

  private record Created(FileTime at, boolean directory) {}
}
