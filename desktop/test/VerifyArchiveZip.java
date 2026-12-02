// Independent Java ZipFile probe, matching the API used by LNReader's
// Android native ZIP module. This is a format test, not an Android UI test.
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

class VerifyArchiveZip {
  static ZipEntry require(ZipFile zip, String name) {
    ZipEntry entry = zip.getEntry(name);
    if (entry == null) throw new IllegalStateException("Missing " + name);
    return entry;
  }
  static void verify(ZipFile zip, String name, long expectedSize) throws Exception {
    ZipEntry entry = require(zip, name);
    CRC32 crc = new CRC32();
    long size = 0;
    byte[] buffer = new byte[65536];
    try (InputStream input = zip.getInputStream(entry)) {
      int count;
      while ((count = input.read(buffer)) != -1) {
        crc.update(buffer, 0, count);
        size += count;
      }
    }
    if (size != entry.getSize() || crc.getValue() != entry.getCrc() ||
        (expectedSize >= 0 && size != expectedSize))
      throw new IllegalStateException("Invalid CRC or size: " + name);
  }
  public static void main(String[] args) throws Exception {
    Path archive = Path.of(args[0]);
    int books = Integer.parseInt(args[1]), chapters = Integer.parseInt(args[2]);
    int images = Integer.parseInt(args[3]);
    long imageBytes = Long.parseLong(args[4]);
    Path nested = Files.createTempFile(archive.getParent(), "java-nested-", ".zip");
    try {
      try (ZipFile zip = new ZipFile(archive.toFile())) {
        if (zip.size() != books * 2 + 6) throw new IllegalStateException("Outer entry count " + zip.size());
        verify(zip, "Version.json", -1);
        verify(zip, "NovelAndChapters/" + books + ".json", -1);
        verify(zip, "Covers/" + books, -1);
        try (InputStream input = zip.getInputStream(require(zip, "novel-files.zip"))) {
          Files.copy(input, nested, StandardCopyOption.REPLACE_EXISTING);
        }
      }
      try (ZipFile zip = new ZipFile(nested.toFile())) {
        if (zip.size() != books + images) throw new IllegalStateException("Nested entry count " + zip.size());
        verify(zip, "archive-stress/1/1/0.b64.png", imageBytes);
        verify(zip, "archive-stress/" + books + "/" + ((books - 1) * chapters + 1) + "/index.html", -1);
      }
      System.out.println("JAVA ZIP64 PROBE PASSED");
    } finally {
      Files.deleteIfExists(nested);
    }
  }
}
