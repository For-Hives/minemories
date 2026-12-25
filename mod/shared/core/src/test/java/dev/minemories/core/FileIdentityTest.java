package dev.minemories.core;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import org.junit.jupiter.api.Test;

class FileIdentityTest {
  /** What Windows answers: real times, never a file key. */
  private record Attributes(Object fileKey, long created, boolean isDirectory)
      implements BasicFileAttributes {
    @Override
    public FileTime lastModifiedTime() {
      return FileTime.fromMillis(created + 5_000);
    }

    @Override
    public FileTime lastAccessTime() {
      return FileTime.fromMillis(created + 9_000);
    }

    @Override
    public FileTime creationTime() {
      return FileTime.fromMillis(created);
    }

    @Override
    public boolean isRegularFile() {
      return !isDirectory;
    }

    @Override
    public boolean isSymbolicLink() {
      return false;
    }

    @Override
    public boolean isOther() {
      return false;
    }

    @Override
    public long size() {
      return 0;
    }
  }

  @Test
  void usesTheFileKeyWhenTheFileSystemHasOne() {
    Object key = new Object();
    assertSame(key, FileIdentity.of(new Attributes(key, 1, false)));
  }

  @Test
  void identifiesAnEntryWithoutFileKeyByItsCreation() {
    Object first = FileIdentity.of(new Attributes(null, 1_000, false));
    assertNotNull(first);
    assertEquals(first, FileIdentity.of(new Attributes(null, 1_000, false)));
    assertNotEquals(first, FileIdentity.of(new Attributes(null, 2_000, false)));
    assertNotEquals(first, FileIdentity.of(new Attributes(null, 1_000, true)));
  }

  @Test
  void refusesMissingAttributes() {
    assertThrows(NullPointerException.class, () -> FileIdentity.of(null));
  }
}
