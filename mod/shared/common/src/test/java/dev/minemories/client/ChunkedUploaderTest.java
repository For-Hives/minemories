package dev.minemories.client;

import static org.junit.jupiter.api.Assertions.*;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.http.HttpClient;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ChunkedUploaderTest {
  @TempDir Path temporary;
  private HttpServer server;

  @AfterEach
  void stop() {
    if (server != null) server.stop(0);
  }

  private String start(com.sun.net.httpserver.HttpHandler handler) throws IOException {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/api/mod/uploads", handler);
    server.start();
    return "http://127.0.0.1:" + server.getAddress().getPort();
  }

  private static void respond(HttpExchange exchange, int status, String body) throws IOException {
    byte[] bytes = body.getBytes(java.nio.charset.StandardCharsets.UTF_8);
    exchange.sendResponseHeaders(status, bytes.length);
    try (var output = exchange.getResponseBody()) {
      output.write(bytes);
    }
  }

  private static String session(long offset, boolean completed) {
    return "{\"offset\":"
        + offset
        + ",\"chunkSize\":"
        + ChunkedUploader.CHUNK_BYTES
        + ",\"completed\":"
        + completed
        + "}";
  }

  private ChunkedUploader uploader() {
    return new ChunkedUploader(
        HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build(), 0);
  }

  private Path capture(int size) throws IOException {
    Path file = temporary.resolve("capture.glb");
    byte[] bytes = new byte[size];
    Arrays.fill(bytes, (byte) 42);
    Files.write(file, bytes);
    return file;
  }

  @Test
  void changedIdentityStopsBeforeNetworkAndKeepsResumableState() throws Exception {
    Path file = capture(64);
    AtomicInteger requests = new AtomicInteger();
    String url =
        start(
            exchange -> {
              requests.incrementAndGet();
              respond(exchange, 200, session(0, false));
            });
    var guarded =
        new ChunkedUploader(
            HttpClient.newHttpClient(),
            0,
            java.util.function.UnaryOperator.identity(),
            request -> {
              throw new InterruptedException("Identity changed");
            });
    assertThrows(
        InterruptedException.class,
        () -> guarded.upload(url, "token", file, new JsonObject(), offset -> {}));
    assertEquals(0, requests.get());
    assertTrue(Files.isRegularFile(file.resolveSibling("capture.glb.upload.properties")));
    assertEquals(64, Files.size(file));
  }

  @Test
  void pacedPublisherPreservesLengthBytesAndStopsBeforeCompletionWhenContextChanges()
      throws Exception {
    var allowed = new java.util.concurrent.atomic.AtomicBoolean(true);
    var cancel = new java.util.concurrent.atomic.AtomicBoolean(false);
    var completions = new AtomicInteger();
    byte[] expected = new byte[65536];
    Arrays.fill(expected, (byte) 42);
    String url =
        start(
            exchange -> {
              if (exchange.getRequestMethod().equals("PUT")) {
                assertEquals("65536", exchange.getRequestHeaders().getFirst("Content-Length"));
                if (cancel.get()) {
                  assertTrue(exchange.getRequestBody().read(new byte[8192]) > 0);
                  allowed.set(false);
                  exchange.close();
                } else {
                  assertArrayEquals(expected, exchange.getRequestBody().readAllBytes());
                  respond(exchange, 200, session(expected.length, false));
                }
              } else if (exchange.getRequestURI().getPath().endsWith("/complete")) {
                completions.incrementAndGet();
                respond(exchange, 201, "{}");
              } else respond(exchange, 200, session(0, false));
            });
    Path file = capture(expected.length);
    var paced =
        new ChunkedUploader(
            HttpClient.newHttpClient(),
            0,
            java.util.function.UnaryOperator.identity(),
            new UploadPacer(UploadPacer.AFK_BYTES_PER_SECOND, allowed::get));
    long start = System.nanoTime();
    paced.upload(url, "token", file, new JsonObject(), offset -> {});
    assertTrue(
        System.nanoTime() - start >= 100_000_000L,
        "64 KiB cannot bypass the actual HTTP publisher rate");
    assertEquals(1, completions.get());
    cancel.set(true);
    var stopped =
        new ChunkedUploader(
            HttpClient.newHttpClient(),
            0,
            java.util.function.UnaryOperator.identity(),
            new UploadPacer(UploadPacer.AFK_BYTES_PER_SECOND, allowed::get));
    assertThrows(
        IOException.class,
        () -> stopped.upload(url, "token", file, new JsonObject(), offset -> {}));
    assertEquals(1, completions.get());
    assertTrue(Files.exists(file.resolveSibling("capture.glb.upload.properties")));
    assertArrayEquals(expected, Files.readAllBytes(file));
  }

  @Test
  void historyUploadKeepsOriginalBytesAndMetadataWhileANewerCaptureIsWritten() throws Exception {
    var time = java.time.Instant.parse("2026-10-12T12:00:00Z");
    byte[] bytes = new byte[64];
    Arrays.fill(bytes, (byte) 42);
    Path old =
        CaptureHistory.save(
            temporary,
            time,
            "{\"worldName\":\"Original world\",\"x\":12}",
            file -> Files.write(file, bytes));
    AtomicInteger initialized = new AtomicInteger();
    String url =
        start(
            exchange -> {
              if (exchange.getRequestMethod().equals("PUT")) {
                CaptureHistory.save(
                    temporary,
                    time.plusSeconds(10),
                    "{\"worldName\":\"New world\",\"x\":99}",
                    file -> Files.write(file, new byte[64]));
                assertArrayEquals(bytes, exchange.getRequestBody().readAllBytes());
                respond(exchange, 200, session(64, false));
              } else if (exchange.getRequestURI().getPath().endsWith("/complete")) {
                respond(exchange, 201, "{}");
              } else {
                JsonObject payload =
                    JsonParser.parseString(
                            new String(
                                exchange.getRequestBody().readAllBytes(),
                                java.nio.charset.StandardCharsets.UTF_8))
                        .getAsJsonObject();
                assertEquals(
                    "Original world",
                    payload.getAsJsonObject("metadata").get("worldName").getAsString());
                assertEquals(12, payload.getAsJsonObject("metadata").get("x").getAsInt());
                initialized.incrementAndGet();
                respond(exchange, 201, session(0, false));
              }
            });
    uploader().upload(url, "test-token", old, CaptureHistory.metadata(old), ignored -> {});
    assertEquals(1, initialized.get());
    assertArrayEquals(bytes, Files.readAllBytes(old));
    assertNotEquals(old, CaptureHistory.latest(temporary));
    assertEquals(
        "New world",
        CaptureHistory.metadata(CaptureHistory.latest(temporary)).get("worldName").getAsString());
  }

  @Test
  void retriesLostAcknowledgementWithoutDuplicatingChunksOrFinalization() throws Exception {
    int size = ChunkedUploader.CHUNK_BYTES + 20;
    Path file = capture(size);
    AtomicInteger chunks = new AtomicInteger();
    AtomicInteger completes = new AtomicInteger();
    List<Long> offsets = new ArrayList<>();
    List<Long> progress = new ArrayList<>();
    String url =
        start(
            exchange -> {
              assertEquals(
                  "Bearer test-token", exchange.getRequestHeaders().getFirst("Authorization"));
              if (exchange.getRequestURI().getPath().endsWith("/complete")) {
                int attempt = completes.incrementAndGet();
                respond(
                    exchange, attempt == 1 ? 503 : 200, attempt == 1 ? "{}" : "{\"id\":\"saved\"}");
              } else if (exchange.getRequestMethod().equals("PUT")) {
                long offset =
                    Long.parseLong(exchange.getRequestHeaders().getFirst("Upload-Offset"));
                byte[] bytes = exchange.getRequestBody().readAllBytes();
                assertTrue(bytes.length <= ChunkedUploader.CHUNK_BYTES);
                assertEquals(42, bytes[0]);
                offsets.add(offset);
                int attempt = chunks.incrementAndGet();
                respond(
                    exchange,
                    attempt == 1 ? 503 : 200,
                    attempt == 1 ? "{}" : session(offset + bytes.length, false));
              } else {
                JsonObject input =
                    JsonParser.parseString(
                            new String(
                                exchange.getRequestBody().readAllBytes(),
                                java.nio.charset.StandardCharsets.UTF_8))
                        .getAsJsonObject();
                assertEquals(size, input.get("size").getAsInt());
                assertEquals(64, input.get("sha256").getAsString().length());
                respond(exchange, 201, session(0, false));
              }
            });
    uploader().upload(url, "test-token", file, new JsonObject(), progress::add);
    assertEquals(List.of(0L, 0L, (long) ChunkedUploader.CHUNK_BYTES), offsets);
    assertEquals(List.of(0L, (long) ChunkedUploader.CHUNK_BYTES, (long) size), progress);
    assertEquals(2, completes.get());
    assertFalse(Files.exists(file.resolveSibling("capture.glb.upload.properties")));
  }

  @Test
  void resumesPersistedSessionAfterRetriesAreExhausted() throws Exception {
    int size = ChunkedUploader.CHUNK_BYTES + 20;
    Path file = capture(size);
    AtomicInteger acceptedOffset = new AtomicInteger();
    AtomicInteger initialization = new AtomicInteger();
    List<String> ids = new ArrayList<>();
    List<Long> offsets = new ArrayList<>();
    String url =
        start(
            exchange -> {
              if (exchange.getRequestURI().getPath().endsWith("/complete")) {
                respond(exchange, 201, "{}");
              } else if (exchange.getRequestMethod().equals("PUT")) {
                long offset =
                    Long.parseLong(exchange.getRequestHeaders().getFirst("Upload-Offset"));
                byte[] bytes = exchange.getRequestBody().readAllBytes();
                offsets.add(offset);
                if (offset > 0 && initialization.get() == 1) {
                  respond(exchange, 503, "{}");
                  return;
                }
                acceptedOffset.set((int) offset + bytes.length);
                respond(exchange, 200, session(acceptedOffset.get(), false));
              } else {
                initialization.incrementAndGet();
                JsonObject input =
                    JsonParser.parseString(
                            new String(
                                exchange.getRequestBody().readAllBytes(),
                                java.nio.charset.StandardCharsets.UTF_8))
                        .getAsJsonObject();
                ids.add(input.get("id").getAsString());
                respond(exchange, 200, session(acceptedOffset.get(), false));
              }
            });
    assertThrows(
        IOException.class,
        () -> uploader().upload(url, "test-token", file, new JsonObject(), ignored -> {}));
    Path state = file.resolveSibling("capture.glb.upload.properties");
    assertTrue(Files.exists(state));
    assertFalse(Files.readString(state).contains("test-token"));
    uploader().upload(url, "test-token", file, new JsonObject(), ignored -> {});
    assertEquals(ids.get(0), ids.get(1));
    assertEquals(5, offsets.size());
    assertEquals((long) ChunkedUploader.CHUNK_BYTES, offsets.get(4));
    assertFalse(Files.exists(state));
  }

  @Test
  void permanentAuthorizationFailureIsNotRetried() throws Exception {
    Path file = capture(20);
    AtomicInteger calls = new AtomicInteger();
    String url =
        start(
            exchange -> {
              calls.incrementAndGet();
              respond(exchange, 401, "{}");
            });
    assertThrows(
        IOException.class,
        () -> uploader().upload(url, "bad-token", file, new JsonObject(), ignored -> {}));
    assertEquals(1, calls.get());
  }

  @Test
  void aFileTheApiRefusesSaysRetryingWillNotHelp() throws Exception {
    Path file = capture(20);
    String url =
        start(
            exchange -> {
              String path = exchange.getRequestURI().getPath();
              if (path.endsWith("/complete"))
                respond(exchange, 400, "{\"error\":\"invalid_glb_or_checksum\"}");
              else if (exchange.getRequestMethod().equals("PUT"))
                respond(exchange, 200, "{\"offset\":20}");
              else respond(exchange, 200, session(0, false));
            });
    IOException error =
        assertThrows(
            IOException.class,
            () -> uploader().upload(url, "test-token", file, new JsonObject(), ignored -> {}));
    assertEquals(ChunkedUploader.INVALID_GLB_MESSAGE, error.getMessage());
    assertFalse(error.getMessage().contains("Retry"));
  }

  @Test
  void quotaRefusalPreservesLocalCaptureAndSessionForRetryAfterSpaceIsFreed() throws Exception {
    Path file = capture(20);
    byte[] original = Files.readAllBytes(file);
    AtomicInteger calls = new AtomicInteger();
    List<String> ids = new ArrayList<>();
    String url =
        start(
            exchange -> {
              JsonObject input =
                  JsonParser.parseString(
                          new String(
                              exchange.getRequestBody().readAllBytes(),
                              java.nio.charset.StandardCharsets.UTF_8))
                      .getAsJsonObject();
              ids.add(input.get("id").getAsString());
              int attempt = calls.incrementAndGet();
              respond(
                  exchange,
                  attempt == 1 ? 413 : 200,
                  attempt == 1 ? "{\"error\":\"storage_quota_exceeded\"}" : session(20, true));
            });
    IOException error =
        assertThrows(
            IOException.class,
            () -> uploader().upload(url, "test-token", file, new JsonObject(), ignored -> {}));
    assertEquals(StorageQuota.NO_SPACE_MESSAGE, error.getMessage());
    assertEquals(1, calls.get());
    assertArrayEquals(original, Files.readAllBytes(file));
    Path state = file.resolveSibling("capture.glb.upload.properties");
    assertTrue(Files.exists(state));
    assertFalse(Files.readString(state).contains("test-token"));
    uploader().upload(url, "test-token", file, new JsonObject(), ignored -> {});
    assertEquals(ids.getFirst(), ids.getLast());
    assertEquals(2, calls.get());
    assertFalse(Files.exists(state));
    assertArrayEquals(original, Files.readAllBytes(file));
  }

  @Test
  void unrelated413ResponsesDoNotClaimTheGalleryIsFull() throws Exception {
    Path file = capture(20);
    AtomicInteger calls = new AtomicInteger();
    List<String> bodies =
        List.of(
            "<html>storage_quota_exceeded</html>",
            "{\"error\":123}",
            "{\"error\":\"glb_too_large\"}",
            "{\"error\":null}",
            "{}");
    String url = start(exchange -> respond(exchange, 413, bodies.get(calls.getAndIncrement())));
    for (String ignored : bodies) {
      IOException error =
          assertThrows(
              IOException.class,
              () -> uploader().upload(url, "test-token", file, new JsonObject(), offset -> {}));
      assertTrue(error.getMessage().contains("HTTP 413"));
      assertFalse(error.getMessage().contains("Not enough space"));
    }
    assertEquals(bodies.size(), calls.get());
    assertTrue(Files.exists(file));
  }

  @Test
  void rejectsOversizedFileBeforeContactingServer() throws Exception {
    Path file = temporary.resolve("large.glb");
    try (var output = new java.io.RandomAccessFile(file.toFile(), "rw")) {
      output.setLength(ChunkedUploader.MAX_BYTES + 1);
    }
    assertThrows(
        IOException.class,
        () ->
            uploader()
                .upload("http://127.0.0.1:1", "token", file, new JsonObject(), ignored -> {}));
  }

  @Test
  void completedSessionDoesNotSendChunksAgain() throws Exception {
    Path file = capture(20);
    AtomicInteger calls = new AtomicInteger();
    String url =
        start(
            exchange -> {
              calls.incrementAndGet();
              respond(exchange, 200, session(20, true));
            });
    uploader().upload(url, "token", file, new JsonObject(), ignored -> {});
    assertEquals(1, calls.get());
  }

  @Test
  void rejectsAnInvalidServerOffset() throws Exception {
    Path file = capture(20);
    String url = start(exchange -> respond(exchange, 200, session(21, false)));
    assertThrows(
        IOException.class,
        () -> uploader().upload(url, "token", file, new JsonObject(), ignored -> {}));
  }

  @Test
  void remembersTheLastExchangeSoADiagnosticNamesTheStatusAndTheErrorCode() throws Exception {
    Path file = capture(20);
    String url =
        start(
            exchange -> {
              if (exchange.getRequestURI().getPath().endsWith("/complete"))
                respond(
                    exchange,
                    400,
                    "{\"error\":\"invalid_glb_or_checksum\",\"reason\":\"glb_geometry_bytes\"}");
              else if (exchange.getRequestMethod().equals("PUT"))
                respond(exchange, 200, "{\"offset\":20}");
              else respond(exchange, 200, session(0, false));
            });
    var uploader = uploader();
    assertNull(uploader.lastHttp());
    assertThrows(
        IOException.class,
        () -> uploader.upload(url, "test-token", file, new JsonObject(), ignored -> {}));
    var http = uploader.lastHttp();
    assertEquals("complete", http.request());
    assertEquals(400, http.status());
    assertEquals("invalid_glb_or_checksum", http.error());
    assertEquals("glb_geometry_bytes", http.reason());
    assertEquals(1, http.attempts());
  }

  @Test
  void countsTheAttemptsOfATransientFailureAndReadsRetryAfter() throws Exception {
    Path file = capture(20);
    String url =
        start(
            exchange -> {
              exchange.getResponseHeaders().add("Retry-After", "7");
              respond(exchange, 503, "<html>proxy</html>");
            });
    var uploader = uploader();
    assertThrows(
        IOException.class,
        () -> uploader.upload(url, "test-token", file, new JsonObject(), ignored -> {}));
    var http = uploader.lastHttp();
    assertEquals("initialize", http.request());
    assertEquals(3, http.attempts());
    assertEquals(503, http.status());
    assertNull(http.error());
    assertEquals(7, http.retryAfterSeconds());
  }

  @Test
  void rateLimitIsNotRetriedAndKeepsTheRetryAfterDelay() throws Exception {
    Path file = capture(20);
    AtomicInteger calls = new AtomicInteger();
    String url =
        start(
            exchange -> {
              calls.incrementAndGet();
              exchange.getResponseHeaders().add("Retry-After", "42");
              respond(exchange, 429, "{}");
            });
    IOException error =
        assertThrows(
            IOException.class,
            () -> uploader().upload(url, "test-token", file, new JsonObject(), ignored -> {}));
    assertEquals(1, calls.get());
    var failure = ChunkedUploader.classify(new java.util.concurrent.CompletionException(error));
    assertEquals(UploadFailure.Kind.RATE_LIMITED, failure.kind());
    assertEquals(42, failure.retryAfterSeconds());
  }

  @Test
  void failuresAreClassifiedForBatchUploads() {
    assertEquals(
        UploadFailure.Kind.OTHER, ChunkedUploader.classify(new IllegalStateException("x")).kind());
    assertEquals(
        UploadFailure.Kind.OTHER, ChunkedUploader.classify(new IOException("network")).kind());
  }

  @Test
  void unauthorizedAndFullGalleryStopBatchesButOtherRefusalsDoNot() throws Exception {
    for (int status : new int[] {401, 403, 413, 422}) {
      Path file = capture(20);
      String url =
          start(
              exchange ->
                  respond(
                      exchange,
                      status,
                      status == 413 ? "{\"error\":\"storage_quota_exceeded\"}" : "{}"));
      IOException error =
          assertThrows(
              IOException.class,
              () -> uploader().upload(url, "test-token", file, new JsonObject(), ignored -> {}));
      server.stop(0);
      server = null;
      var kind = ChunkedUploader.classify(error).kind();
      assertEquals(
          switch (status) {
            case 413 -> UploadFailure.Kind.QUOTA;
            case 422 -> UploadFailure.Kind.OTHER;
            default -> UploadFailure.Kind.UNAUTHORIZED;
          },
          kind);
    }
  }
}
