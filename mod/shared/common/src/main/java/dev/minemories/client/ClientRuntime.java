package dev.minemories.client;

import com.mojang.blaze3d.vertex.PoseStack;
import com.mojang.blaze3d.vertex.VertexConsumer;
import com.mojang.brigadier.arguments.IntegerArgumentType;
import com.mojang.brigadier.arguments.StringArgumentType;
import dev.minemories.client.mods.ModVolumes;
import dev.minemories.client.mods.create.CreateContraptions;
import dev.minemories.client.mods.flywheel.FlywheelCaptureBridge;
import dev.minemories.client.volume.CaptureVolume;
import dev.minemories.client.volume.VolumeCapture;
import dev.minemories.core.GlbCategory;
import dev.minemories.core.GlbLimitException;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.lang.ref.WeakReference;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import javax.imageio.ImageIO;
import net.minecraft.ChatFormatting;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.Tooltip;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.options.OptionsScreen;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.client.renderer.LevelRenderer;
import net.minecraft.client.renderer.RenderType;
import net.minecraft.client.renderer.block.model.BakedQuad;
import net.minecraft.client.renderer.blockentity.BlockEntityRenderDispatcher;
import net.minecraft.client.renderer.texture.OverlayTexture;
import net.minecraft.client.renderer.texture.TextureAtlasSprite;
import net.minecraft.client.resources.language.I18n;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.HoverEvent;
import net.minecraft.resources.ResourceKey;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.RenderShape;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.status.ChunkStatus;
import net.minecraft.world.level.levelgen.Heightmap;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.level.storage.LevelResource;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import org.lwjgl.glfw.GLFW;

public final class ClientRuntime {
  private static final int VERTEX_STRIDE = 8;
  private static final KeyMapping OPEN_SCREEN =
      new KeyMapping("key.minemories.open", GLFW.GLFW_KEY_M, "key.categories.minemories");
  private static boolean menuKeyChecked;
  private static WeakReference<Button> optionsButton = new WeakReference<>(null);
  private static final org.slf4j.Logger LOGGER = com.mojang.logging.LogUtils.getLogger();
  // All exploration state is owned by the Minecraft client thread, including pause rendering.
  private static final ExplorationState EXPLORATION = new ExplorationState();

  private static final class ExplorationState {
    private ExplorationDepth depth = new ExplorationDepth();
    private VisitedZones zones = new VisitedZones();
    private ZoneInsights insights = new ZoneInsights();
    private boolean zonesWritable;
    private Path path;
    private boolean writable;
    private long lastSaveMs;
  }

  private static long lastAfkCheckMs;
  private static long lastDiagnosticsCheckMs;
  private static boolean afkUploadPending;
  private static net.minecraft.client.multiplayer.ClientLevel afkUploadWorld;
  // Client-thread ownership, like exploration: no lazy publication of static jobs/settings.
  private static final CaptureState CAPTURES = new CaptureState();

  private static final class CaptureState {
    private ProgressiveGameCapture job;
    private PairingClient.CaptureSettings settings;
  }

  private static DiagnosticsClient.Operation afkDiagnostics;
  private static final PairingReminder PAIRING_REMINDER = new PairingReminder();
  private static java.util.function.Supplier<Screen> pendingScreen;
  private static long resourceEpoch;
  private static final RemoteCaptureSession REMOTE_CAPTURE_SESSION = new RemoteCaptureSession();

  static void clientSettingsChanged() {
    CAPTURES.settings = null;
    REMOTE_CAPTURE_SESSION.settingsChanged();
  }

  static String afkCaptureStatus() {
    if (CAPTURES.job == null) return "";
    if (CAPTURES.job.cancelled()) return "Stopping the AFK capture…";
    return CAPTURES.job.suspended()
        ? "AFK capture paused while you are active."
        : "AFK capture running in the background…";
  }

  private static boolean manualCaptureAllowed() {
    if (CAPTURES.job == null) return true;
    CAPTURES.job.cancel("Manual capture requested.");
    lastActivityMs = System.currentTimeMillis();
    captureFailure = I18n.get("minemories.chat.afk_running");
    tell(captureFailure);
    return false;
  }

  static final int DEFAULT_CAPTURE_RADIUS = CaptureBounds.DEFAULT_RADIUS;
  private static long lastActivityMs = System.currentTimeMillis();
  private static double lastPlayerX;
  private static double lastPlayerY;
  private static double lastPlayerZ;
  private static float lastPlayerYaw;
  private static float lastPlayerPitch;
  private static boolean playerPositionKnown;
  private static BlockPos selectionFirst;
  private static BlockPos selectionSecond;
  private static ResourceKey<Level> selectionDimension;
  private static String captureFailure = "Capture failed. Check the world and the area.";

  static String captureFailure() {
    return captureFailure;
  }

  /** Technical, non-personal fields written into the GLB: Minecraft, loader, mod and dimension. */
  static String[] glbSource(com.google.gson.JsonObject metadata) {
    var dimension = metadata.get("dimension");
    String minecraft = "", loader = "", mod = "";
    // Best effort: the description is optional and must never fail a capture.
    try {
      minecraft = net.minecraft.SharedConstants.getCurrentVersion().getName();
      loader = ClientPlatforms.current().loaderVersion();
      mod = ClientPlatforms.current().modVersion();
    } catch (RuntimeException unavailable) {
      LOGGER.debug("GLB source description unavailable", unavailable);
    }
    return new String[] {
      minecraft,
      loader,
      mod,
      dimension != null && dimension.isJsonPrimitive() ? dimension.getAsString() : ""
    };
  }

  static com.google.gson.JsonObject currentCaptureMetadata(BlockPos position) {
    Minecraft mc = Minecraft.getInstance();
    var level = mc.level;
    var currentServer = mc.getCurrentServer();
    com.google.gson.JsonObject metadata = new com.google.gson.JsonObject();
    metadata.addProperty("capturedAt", Instant.now().toString());
    metadata.addProperty("x", position == null ? null : position.getX() + 0.5);
    metadata.addProperty("y", position == null ? null : position.getY() + 0.5);
    metadata.addProperty("z", position == null ? null : position.getZ() + 0.5);
    metadata.addProperty(
        "dimension", level == null ? null : level.dimension().location().toString());
    metadata.addProperty(
        "biome",
        level == null || position == null
            ? null
            : level
                .getBiome(position)
                .unwrapKey()
                .map(key -> key.location().toString())
                .orElse(null));
    metadata.addProperty("dayTime", level == null ? null : level.getDayTime());
    metadata.addProperty("raining", level == null ? null : level.isRaining());
    metadata.addProperty("thundering", level == null ? null : level.isThundering());
    var localServer = mc.getSingleplayerServer();
    if (localServer != null) {
      var worldData = localServer.getWorldData();
      metadata.addProperty("worldName", worldData.getLevelName());
      metadata.addProperty("seed", Long.toString(worldData.worldGenOptions().seed()));
      metadata.addProperty("serverName", (String) null);
      try {
        var screenshot = localServer.getWorldScreenshotFile();
        if (screenshot.isPresent())
          metadata.addProperty("thumbnail", CaptureIcon.read(screenshot.get()));
      } catch (IOException ignored) {
        metadata.addProperty("thumbnail", (String) null);
      }
    } else if (currentServer != null) {
      metadata.addProperty("worldName", (String) null);
      String serverName = currentServer.name;
      metadata.addProperty(
          "serverName", serverName == null || serverName.isBlank() ? currentServer.ip : serverName);
      byte[] icon = currentServer.getIconBytes();
      metadata.addProperty("thumbnail", CaptureIcon.encode(icon));
    } else {
      metadata.addProperty("worldName", (String) null);
      metadata.addProperty("serverName", (String) null);
    }
    if (!metadata.has("thumbnail")) metadata.addProperty("thumbnail", (String) null);
    if (!metadata.has("seed")) metadata.addProperty("seed", (String) null);
    return metadata;
  }

  private static final String COMMAND = "/minemories";

  /**
   * One help row: the command as typed, the translated line that explains it, and its arguments.
   */
  private record HelpRow(String command, boolean needsArgument, String key, Object... args) {}

  /** The help follows what players do in order: save, pick an area, send, open a screen. */
  private static List<List<Object>> helpSections() {
    return List.of(
        List.of(
            "minemories.help.section_save",
            new HelpRow("export", false, "minemories.help.export"),
            new HelpRow(
                "export ", true, "minemories.help.export_radius", 2, DEFAULT_CAPTURE_RADIUS)),
        List.of(
            "minemories.help.section_area",
            new HelpRow("select first", false, "minemories.help.select_first"),
            new HelpRow("select second", false, "minemories.help.select_second"),
            new HelpRow("export selection", false, "minemories.help.export_selection"),
            new HelpRow("select status", false, "minemories.help.select_status"),
            new HelpRow("select clear", false, "minemories.help.select_clear")),
        List.of(
            "minemories.help.section_gallery",
            new HelpRow("pair ", true, "minemories.help.pair"),
            new HelpRow("upload", false, "minemories.help.upload")),
        List.of(
            "minemories.help.section_screens",
            new HelpRow("settings", false, "minemories.help.settings"),
            new HelpRow("suggestions", false, "minemories.help.suggestions")));
  }

  /** The command to type, as a short text the translated messages can quote. */
  private static String cmd(String arguments) {
    return COMMAND + " " + arguments;
  }

  /**
   * Explains every command in the chat. Each command is clickable: it is typed into the chat box
   * (never run), so the player can still aim at a block or add the missing argument.
   */
  /** One chat line for the player, never sent to the server. */
  private static void chat(Minecraft mc, Component message) {
    if (mc.player != null) mc.player.displayClientMessage(message, false);
  }

  private static int help() {
    Minecraft mc = Minecraft.getInstance();
    if (mc.player == null) return 0;
    chat(
        mc,
        Component.literal("Minemories")
            .withStyle(ChatFormatting.GOLD, ChatFormatting.BOLD)
            .append(
                Component.literal(" · " + I18n.get("minemories.help.title"))
                    .withStyle(ChatFormatting.GRAY)));
    for (List<Object> section : helpSections()) {
      chat(
          mc,
          Component.literal(I18n.get((String) section.get(0))).withStyle(ChatFormatting.YELLOW));
      for (Object entry : section.subList(1, section.size())) {
        HelpRow row = (HelpRow) entry;
        String shown = cmd(row.command()) + (row.needsArgument() ? argumentHint(row) : "");
        chat(
            mc,
            Component.literal("  " + shown)
                .withStyle(
                    style ->
                        style
                            .withColor(ChatFormatting.AQUA)
                            .withClickEvent(
                                new ClickEvent(
                                    ClickEvent.Action.SUGGEST_COMMAND, cmd(row.command())))
                            .withHoverEvent(
                                new HoverEvent(
                                    HoverEvent.Action.SHOW_TEXT,
                                    Component.translatable("minemories.help.click_to_type"))))
                .append(
                    Component.literal(" – " + I18n.get(row.key(), row.args()))
                        .withStyle(ChatFormatting.GRAY)));
      }
    }
    say("minemories.help.footer", menuKeyName());
    return 1;
  }

  private static String argumentHint(HelpRow row) {
    return row.command().startsWith("pair") ? "<code>" : "<radius>";
  }

  public static <S> void registerCommands(com.mojang.brigadier.CommandDispatcher<S> dispatcher) {
    dispatcher.register(
        com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("minemories")
            .executes(ctx -> guarded(ClientRuntime::help))
            .then(
                com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("help")
                    .executes(ctx -> guarded(ClientRuntime::help)))
            .then(
                com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("select")
                    .executes(ctx -> guarded(ClientRuntime::help))
                    .then(
                        com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("first")
                            .executes(ctx -> guarded(() -> selectCorner(true))))
                    .then(
                        com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("second")
                            .executes(ctx -> guarded(() -> selectCorner(false))))
                    .then(
                        com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("clear")
                            .executes(ctx -> guarded(ClientRuntime::clearSelection)))
                    .then(
                        com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("status")
                            .executes(ctx -> guarded(ClientRuntime::selectionStatus))))
            .then(
                com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("export")
                    .executes(ctx -> guarded(() -> export(DEFAULT_CAPTURE_RADIUS)))
                    .then(
                        com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("selection")
                            .executes(ctx -> guarded(ClientRuntime::exportSelection)))
                    .then(
                        com.mojang.brigadier.builder.RequiredArgumentBuilder.<S, Integer>argument(
                                "radius", IntegerArgumentType.integer(2, DEFAULT_CAPTURE_RADIUS))
                            .executes(
                                ctx ->
                                    guarded(
                                        () ->
                                            export(
                                                IntegerArgumentType.getInteger(ctx, "radius"))))))
            .then(
                com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("pair")
                    .executes(ctx -> guarded(ClientRuntime::pairUsage))
                    .then(
                        com.mojang.brigadier.builder.RequiredArgumentBuilder.<S, String>argument(
                                "code", StringArgumentType.word())
                            .executes(
                                ctx ->
                                    guarded(
                                        () -> pair(StringArgumentType.getString(ctx, "code"))))))
            .then(
                com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("upload")
                    .executes(ctx -> guarded(ClientRuntime::uploadCapture)))
            .then(
                com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("settings")
                    .executes(
                        ctx -> {
                          openLater(() -> new SimpleHubScreen(null));
                          return 1;
                        }))
            .then(
                com.mojang.brigadier.builder.LiteralArgumentBuilder.<S>literal("suggestions")
                    .executes(
                        ctx -> {
                          openLater(() -> new SuggestedZonesScreen(null));
                          return 1;
                        })));
  }

  /**
   * A command that throws must not take the game down or vanish silently: the error is reported
   * (only when diagnostics are on) and the player gets a plain message.
   */
  private static int guarded(java.util.function.IntSupplier action) {
    try {
      return action.getAsInt();
    } catch (RuntimeException error) {
      LOGGER.error("Minemories command failed", error);
      DiagnosticCrashHook.recordHandled(error);
      tell(I18n.get("minemories.chat.command_failed"));
      return 0;
    }
  }

  // Chat closes after a command runs, so a screen opened inside the command would be replaced.
  static void openLater(java.util.function.Supplier<Screen> screen) {
    pendingScreen = screen;
  }

  public static void initialize(ClientPlatform platform) {
    ClientPlatforms.install(platform);
  }

  public static void registerOpenScreenKey(java.util.function.Consumer<KeyMapping> register) {
    register.accept(OPEN_SCREEN);
  }

  /**
   * The key that opens the Minemories menu, as the Controls screen shows it ("M" on most
   * keyboards).
   */
  static String menuKeyName() {
    return OPEN_SCREEN.getTranslatedKeyMessage().getString();
  }

  /**
   * Once per session, once the loading screen is gone: moves the menu from the default key to the
   * one that types "m" on this keyboard (the comma's place on AZERTY). Key names come from the
   * window system, hence not at registration, which can run before it starts. Forge 1.21.11 ticks
   * during loading, before it reads the mods' keys from options.txt: they all look like defaults
   * then, and saving would overwrite the player's choices.
   */
  private static void followKeyboardLayout(Minecraft mc) {
    if (menuKeyChecked || mc.options == null || mc.getOverlay() != null) return;
    menuKeyChecked = true;
    String target =
        MenuKey.follow(
            OPEN_SCREEN.isDefault(), ClientRuntime::typedBy, key -> boundElsewhere(mc, key));
    if (target == null) return;
    OPEN_SCREEN.setKey(com.mojang.blaze3d.platform.InputConstants.getKey(target));
    KeyMapping.resetMapping();
    mc.options.save();
    LOGGER.info("Minemories menu moved to {}, the key that types M on this keyboard.", target);
  }

  private static String typedBy(String key) {
    try {
      return com.mojang.blaze3d.platform.InputConstants.getKey(key).getDisplayName().getString();
    } catch (RuntimeException unknownKey) {
      return null;
    }
  }

  private static boolean boundElsewhere(Minecraft mc, String key) {
    for (KeyMapping mapping : mc.options.keyMappings) {
      if (mapping != OPEN_SCREEN && key.equals(mapping.saveString())) return true;
    }
    return false;
  }

  public static void resourcesReloaded() {
    resourceEpoch++;
    if (CAPTURES.job != null) CAPTURES.job.cancel("Resources reloaded.");
  }

  /**
   * The pause menu no longer has a Minemories button: it lives in Options, next to "Credits &
   * Attribution". The loader adapters still forward the pause-menu init event, so it stays a no-op.
   */
  public static void addPauseMenuButton(
      Screen value,
      java.util.function.Consumer<Button> add,
      List<? extends GuiEventListener> listeners) {}

  /**
   * Called before every screen render: Options re-arranges its widgets on a window resize without
   * firing the init event again, so the button follows "Credits & Attribution" from here.
   */
  public static void repositionPauseMenuButton(Screen value) {
    Button button = optionsButton.get();
    if (button != null
        && value instanceof OptionsScreen screen
        && screen.children().contains(button)) {
      placeOptionsButton(screen, button, screen.children());
    }
  }

  /** A small square icon button right beside "Credits &amp; Attribution" in the Options screen. */
  public static void addOptionsButton(
      Screen value,
      java.util.function.Consumer<Button> add,
      List<? extends GuiEventListener> listeners) {
    if (!(value instanceof OptionsScreen screen)) return;
    Button button =
        new BrandButton(
            0,
            0,
            Component.literal("Minemories"),
            pressed -> Minecraft.getInstance().setScreen(new SimpleHubScreen(screen)));
    button.setTooltip(Tooltip.create(Component.translatable("minemories.options.button_tooltip")));
    add.accept(button);
    optionsButton = new WeakReference<>(button);
    placeOptionsButton(screen, button, listeners);
  }

  private static void placeOptionsButton(
      Screen screen, Button button, List<? extends GuiEventListener> listeners) {
    List<PauseMenuPlacement.Rect> occupied = new ArrayList<>();
    AbstractWidget credits = null;
    String creditsLabel = I18n.get("options.credits_and_attribution");
    for (GuiEventListener listener : listeners) {
      if (!(listener instanceof AbstractWidget widget) || widget == button || !widget.visible)
        continue;
      occupied.add(
          new PauseMenuPlacement.Rect(
              widget.getX(), widget.getY(), widget.getWidth(), widget.getHeight()));
      if (creditsLabel.equals(widget.getMessage().getString())) credits = widget;
    }
    int size = BrandButton.SIZE;
    int[][] candidates =
        credits == null
            ? new int[][] {{8, 8}}
            : new int[][] {
              {credits.getX() + credits.getWidth() + 4, credits.getY()},
              {credits.getX() - size - 4, credits.getY()},
              {8, 8}
            };
    button.visible = false;
    for (int[] spot : candidates) {
      var rect = new PauseMenuPlacement.Rect(spot[0], spot[1], size, size);
      if (spot[0] >= 0
          && spot[0] + size <= screen.width
          && occupied.stream().noneMatch(rect::overlaps)) {
        button.setX(spot[0]);
        button.setY(spot[1]);
        button.visible = true;
        return;
      }
    }
  }

  public static void openFromShortcut() {
    // Record short descents during active play; the wall-clock render check remains for pause.
    trackExploration(Minecraft.getInstance(), System.currentTimeMillis());
    followKeyboardLayout(Minecraft.getInstance());
    while (OPEN_SCREEN.consumeClick()) {
      Minecraft mc = Minecraft.getInstance();
      if (!(mc.screen instanceof SimpleHubScreen || mc.screen instanceof AdvancedScreen)) {
        mc.setScreen(new SimpleHubScreen(mc.screen));
      }
    }
    java.util.function.Supplier<Screen> later = pendingScreen;
    if (later != null) {
      pendingScreen = null;
      try {
        Minecraft.getInstance().setScreen(later.get());
      } catch (RuntimeException error) {
        LOGGER.error("Minemories screen failed to open", error);
        DiagnosticCrashHook.recordHandled(error);
        tell(I18n.get("minemories.chat.command_failed"));
      }
    }
    tickPairingReminder(Minecraft.getInstance());
  }

  private static void tickPairingReminder(Minecraft mc) {
    // The cache is cleared after each settings save; skip the tick instead of guessing.
    PairingClient.CaptureSettings settings = CAPTURES.settings;
    if (settings == null) return;
    boolean inWorld = mc.level != null && mc.player != null;
    if (PAIRING_REMINDER.tick(inWorld, settings.paired(), settings.pairingReminder()))
      sendPairingReminder(mc);
  }

  private static void sendPairingReminder(Minecraft mc) {
    if (mc.player == null) return;
    Component message =
        Component.translatable("minemories.chat.pair_reminder")
            .withStyle(
                style ->
                    style
                        .withColor(ChatFormatting.GOLD)
                        .withClickEvent(
                            new ClickEvent(ClickEvent.Action.RUN_COMMAND, "/minemories settings"))
                        .withHoverEvent(
                            new HoverEvent(
                                HoverEvent.Action.SHOW_TEXT,
                                Component.translatable("minemories.chat.pair_reminder_hover"))));
    mc.player.displayClientMessage(message, false);
  }

  public static void trackAfkKeyboard(int action) {
    if (action != GLFW.GLFW_RELEASE) lastActivityMs = System.currentTimeMillis();
  }

  public static void trackAfkMouse(int action) {
    if (action != GLFW.GLFW_RELEASE) lastActivityMs = System.currentTimeMillis();
  }

  public static void trackAfkSnapshot() {
    Minecraft mc = Minecraft.getInstance();
    long now = System.currentTimeMillis();
    if (now - lastDiagnosticsCheckMs >= 1000) {
      lastDiagnosticsCheckMs = now;
      try {
        PairingClient.diagnosticsTick();
      } catch (RuntimeException ignored) {
        /* Diagnostics never block play. */
      }
    }
    if (REMOTE_CAPTURE_SESSION.connection() instanceof net.minecraft.network.Connection connection
        && !connection.isConnected()) {
      REMOTE_CAPTURE_SESSION.clear();
    }
    if (mc.level != null && mc.player != null && playerMoved(mc.player)) lastActivityMs = now;
    try {
      if (afkUploadPending && mc.level != afkUploadWorld) PairingClient.cancelAfkUpload();
      boolean checked = CAPTURES.settings == null || now - lastAfkCheckMs >= 1000;
      if (checked) {
        lastAfkCheckMs = now;
        CAPTURES.settings = PairingClient.captureSettings();
        trackExploration(mc, now);
      }
      if (CAPTURES.job != null) {
        if (!CAPTURES.job.valid(CAPTURES.settings, resourceEpoch))
          CAPTURES.job.cancel("World, resources or settings changed.");
        if (!CAPTURES.job.done())
          CAPTURES.job.step(
              mc.getOverlay() == null
                  && now - lastActivityMs >= CAPTURES.settings.options().idleMinutes() * 60_000L);
        if (CAPTURES.job.done()) finishAfk(mc, now);
        return;
      }
      if (mc.level == null || mc.player == null) {
        if (EXPLORATION.path != null) {
          saveExploration();
          EXPLORATION.path = null;
          EXPLORATION.depth = new ExplorationDepth();
          EXPLORATION.zones = new VisitedZones();
          EXPLORATION.insights = new ZoneInsights();
        }
        playerPositionKnown = false;
        lastActivityMs = now;
        return;
      }
      if (!checked) return;
      if (!CAPTURES.settings.enabled() || afkUploadPending || PairingClient.isUploading()) return;
      if (AfkTiming.remainingSeconds(
              now, lastActivityMs, lastSnapshotAt(), CAPTURES.settings.options())
          > 0) return;
      afkDiagnostics = PairingClient.beginCaptureDiagnostics();
      int radius = afkRadius(mc, CAPTURES.settings);
      afkDiagnostics.capture("afk", "spool", "around", radius);
      CAPTURES.job = new ProgressiveGameCapture(mc, CAPTURES.settings, resourceEpoch, radius);
      LOGGER.info(
          "AFK progressive capture started (paused={}, radius={}, stored={})",
          mc.isPaused(),
          radius,
          PairingClient.storedCaptureRadius());
    } catch (Exception error) {
      lastActivityMs = now;
      if (CAPTURES.job != null) CAPTURES.job.cancel("Capture failed.");
      if (afkDiagnostics != null) afkDiagnostics.failed(error);
      LOGGER.error("AFK progressive capture failed", error);
      say("minemories.chat.auto_failed");
    }
  }

  private static void finishAfk(Minecraft mc, long now) {
    ProgressiveGameCapture completed = CAPTURES.job;
    CAPTURES.job = null;
    lastActivityMs = now; // Also rate-limit refused/cancelled exports.
    if (completed.cancelled()) {
      afkDiagnostics.success();
      LOGGER.info("AFK capture cancelled: {}", completed.cancellation());
      return;
    }
    try {
      var result = completed.result();
      LOGGER.info(
          "AFK capture phase timings (ns): client={}, preparation={}",
          completed.phases(),
          result.preparation());
      if (!completed.valid(PairingClient.captureSettings(), resourceEpoch)) {
        afkDiagnostics.success();
        LOGGER.info("Completed AFK file preserved locally after context change");
        return;
      }
      afkDiagnostics.captured(result.file());
      var merge = rememberChunks(result.origin(), result.chunks());
      PairingClient.setLastSnapshotAt(now);
      LOGGER.info(
          "AFK capture finished: frames={}, maxStepMs={}, overruns={}, blocks={}, entities={}, quads={}, textures={}",
          completed.frames(),
          completed.maximumStepNanos() / 1_000_000.0,
          completed.overruns(),
          completed.blocks(),
          completed.entities(),
          result.quads(),
          result.textures());
      say("minemories.chat.auto_saved");
      if (merge.identical()) {
        // Nothing was added, moved or changed since the previous capture of these chunks: keep it
        // local only.
        LOGGER.info("AFK capture identical to the previous one: upload skipped, file kept locally");
        return;
      }
      if (!completed.settings().paired()
          || !completed.settings().equals(PairingClient.captureSettings())) return;
      afkUploadPending = true;
      afkUploadWorld = mc.level;
      PairingClient.uploadAfkCapture(result.file(), completed.settings())
          .whenComplete(
              (message, error) ->
                  mc.execute(
                      () -> {
                        afkUploadPending = false;
                        if (error != null) {
                          LOGGER.error("AFK upload failed", error);
                          say("minemories.chat.auto_upload_failed");
                        } else say("minemories.chat.auto_sent");
                      }));
    } catch (RuntimeException error) {
      afkDiagnostics.failed(error);
      LOGGER.error("AFK capture completion failed", error);
      say("minemories.chat.auto_failed");
    }
  }

  private static String currentWorldIdentity(Minecraft mc) {
    var localServer = mc.getSingleplayerServer();
    var currentServer = mc.getCurrentServer();
    var connection = mc.getConnection();
    if (localServer != null)
      return "solo:" + localServer.getWorldPath(LevelResource.ROOT).toAbsolutePath().normalize();
    if (currentServer == null || connection == null || !connection.getConnection().isConnected())
      return null;
    var binding = remoteWorldBinding(mc);
    return "remote:" + remoteId(binding, currentServer.ip, "", "");
  }

  private static String remoteId(
      RemoteCaptureSession.Binding binding, String server, String dimension, String player) {
    if (!binding.configured())
      return CaptureIdentity.remote(server, dimension, player, binding.namespace(), false);
    if (binding.legacyServer() != null)
      return CaptureIdentity.remote(
          binding.legacyServer(), dimension, player, binding.namespace(), true);
    return CaptureIdentity.remoteV2(
        CaptureIdentity.canonicalServer(server), dimension, player, binding.namespace());
  }

  private static String capturePlayerIdentity(Minecraft mc) {
    var connection = mc.getConnection();
    return connection != null
        ? connection.getLocalGameProfile().getId().toString()
        : Objects.requireNonNull(mc.player, "No capture player").getUUID().toString();
  }

  private static RemoteCaptureSession.Binding remoteWorldBinding(Minecraft mc) {
    String server = Objects.requireNonNull(mc.getCurrentServer(), "No remote server").ip;
    var connection = Objects.requireNonNull(mc.getConnection(), "No remote connection");
    return REMOTE_CAPTURE_SESSION.binding(
        connection.getConnection(),
        server,
        () -> {
          try {
            return PairingClient.remoteWorld(server);
          } catch (RuntimeException error) {
            LOGGER.warn(
                "Invalid remote world identifier; keeping captures separated by connection.");
            return null;
          }
        });
  }

  static void identifyCapture(
      com.google.gson.JsonObject metadata, CaptureBounds bounds, boolean selection) {
    Minecraft mc = Minecraft.getInstance();
    String world = currentWorldIdentity(mc);
    if (world == null || mc.level == null || mc.player == null) return;
    String seed =
        metadata.has("seed") && !metadata.get("seed").isJsonNull()
            ? metadata.get("seed").getAsString()
            : null;
    String dimension = mc.level.dimension().location().toString();
    String player = capturePlayerIdentity(mc);
    String id;
    if (mc.getSingleplayerServer() != null) {
      id = CaptureIdentity.world(world, seed, dimension, player);
      metadata.addProperty("worldScope", "world");
    } else {
      if (mc.getConnection() == null) return;
      var currentServer = mc.getCurrentServer();
      if (currentServer == null) return;
      String server = currentServer.ip;
      var binding = remoteWorldBinding(mc);
      id = remoteId(binding, server, dimension, player);
      metadata.addProperty("worldScope", binding.configured() ? "namespace" : "session");
    }
    metadata.addProperty("worldId", id);
    metadata.addProperty("zoneId", CaptureIdentity.zone(id, bounds, selection));
    metadata.addProperty("captureMode", selection ? "selection" : "around");
    CaptureIdentity.geometry(metadata, bounds);
    var capturedPlayer = Minecraft.getInstance().player;
    if (capturedPlayer != null) {
      var origin = metadata.getAsJsonObject("captureOrigin");
      var position = new com.google.gson.JsonArray();
      position.add(capturedPlayer.getX() - origin.get("x").getAsDouble());
      position.add(capturedPlayer.getY() - origin.get("y").getAsDouble());
      position.add(capturedPlayer.getZ() - origin.get("z").getAsDouble());
      metadata.add("minemoriesPlayerPosition", position);
    }
  }

  private static void trackExploration(Minecraft mc, long now) {
    var level = mc.level;
    var player = mc.player;
    if (level == null || player == null) return;
    String world = currentWorldIdentity(mc);
    if (world == null) {
      saveExploration();
      EXPLORATION.path = null;
      EXPLORATION.depth = new ExplorationDepth();
      EXPLORATION.zones = new VisitedZones();
      EXPLORATION.insights = new ZoneInsights();
      EXPLORATION.writable = false;
      return;
    }
    Path path =
        ExplorationDepth.historyPath(
            mc.gameDirectory.toPath().resolve("config/minemories/exploration"),
            world,
            level.dimension().location().toString(),
            capturePlayerIdentity(mc));
    if (!path.equals(EXPLORATION.path)) {
      saveExploration();
      EXPLORATION.path = path;
      boolean persistent =
          mc.getSingleplayerServer() != null || remoteWorldBinding(mc).configured();
      if (!persistent) {
        var memory = REMOTE_CAPTURE_SESSION.exploration(path);
        EXPLORATION.depth = memory.depth();
        EXPLORATION.zones = memory.zones();
        EXPLORATION.insights = new ZoneInsights();
        EXPLORATION.writable = false;
        EXPLORATION.zonesWritable = false;
      } else {
        try {
          EXPLORATION.zones = VisitedZones.read(zoneHistoryPath());
          EXPLORATION.insights = readInsights();
          EXPLORATION.zonesWritable = true;
        } catch (IOException | IllegalArgumentException error) {
          EXPLORATION.zones = new VisitedZones();
          EXPLORATION.insights = new ZoneInsights();
          EXPLORATION.zonesWritable = false;
          LOGGER.warn("Cannot read local zone history; preserving the original file", error);
        }
        try {
          EXPLORATION.depth = ExplorationDepth.read(path);
          EXPLORATION.writable = true;
        } catch (IOException | IllegalArgumentException error) {
          EXPLORATION.depth = new ExplorationDepth();
          EXPLORATION.writable = false;
          LOGGER.warn(
              "Cannot read exploration history; preserving the original file and tracking this session in memory",
              error);
        }
      }
    }
    BlockPos position = player.blockPosition();
    boolean loaded = chunkLoaded(mc, position.getX(), position.getZ());
    EXPLORATION.zones.sample(
        position.getX(),
        position.getZ(),
        now,
        !mc.isPaused() && mc.isWindowActive() && now - lastActivityMs < 60_000,
        loaded);
    if (loaded) EXPLORATION.depth.record(position.getX(), position.getY(), position.getZ());
    if (now - EXPLORATION.lastSaveMs >= 10_000) {
      EXPLORATION.lastSaveMs = now;
      saveExploration();
    }
  }

  static boolean chunkLoaded(Minecraft mc, int x, int z) {
    var level = mc.level;
    if (level == null) return false;
    // ClientLevel.hasChunkAt always returns true. Requesting without a fallback
    // distinguishes received terrain from the empty chunk without loading anything.
    return level
            .getChunkSource()
            .getChunk(Math.floorDiv(x, 16), Math.floorDiv(z, 16), ChunkStatus.FULL, false)
        != null;
  }

  static int captureBottom(ClientLevel level, CaptureBounds bounds, int surfaceFloor) {
    saveExploration();
    return followBuilds(
        level,
        bounds,
        EXPLORATION.depth.captureBottom(
            bounds.minX(),
            bounds.maxX(),
            bounds.minZ(),
            bounds.maxZ(),
            surfaceFloor,
            bounds.minY()));
  }

  /**
   * Lowers an automatic bottom through the builds that reach the cut (see {@link BuildDepth}), read
   * from the loaded chunks of the capture area: block entities from each chunk's own list, light
   * sources only in the band around the cut and only in the chunk sections that may hold one.
   */
  static int followBuilds(ClientLevel level, CaptureBounds area, int bottom) {
    int floor = level.getMinBuildHeight();
    var builds = new BuildDepth.Builds(bottom, floor);
    int lightBottom = BuildDepth.lightBottom(bottom, floor);
    int top = Math.min(BuildDepth.scanTop(bottom), level.getMaxBuildHeight() - 1);
    for (int chunkZ = Math.floorDiv(area.minZ(), 16);
        chunkZ <= Math.floorDiv(area.maxZ(), 16);
        chunkZ++) {
      for (int chunkX = Math.floorDiv(area.minX(), 16);
          chunkX <= Math.floorDiv(area.maxX(), 16);
          chunkX++) {
        var chunk = level.getChunkSource().getChunk(chunkX, chunkZ, ChunkStatus.FULL, false);
        if (chunk == null) continue;
        for (var entity : chunk.getBlockEntities().values()) {
          BlockPos pos = entity.getBlockPos();
          if (!CutBoundary.outside(area, pos.getX(), area.minY(), pos.getZ())
              && BuildDepth.builtBlockEntity(blockPath(entity.getBlockState())))
            builds.blockEntity(chunkX, chunkZ, pos.getY());
        }
        for (int sectionY = Math.floorDiv(lightBottom, 16);
            sectionY <= Math.floorDiv(top, 16);
            sectionY++) {
          int index = chunk.getSectionIndexFromSectionY(sectionY);
          if (index < 0 || index >= chunk.getSections().length) continue;
          var section = chunk.getSection(index);
          if (section.hasOnlyAir() || !section.maybeHas(ClientRuntime::builtLight)) continue;
          int x0 = Math.max(area.minX(), chunkX * 16), x1 = Math.min(area.maxX(), chunkX * 16 + 15);
          int z0 = Math.max(area.minZ(), chunkZ * 16), z1 = Math.min(area.maxZ(), chunkZ * 16 + 15);
          int y0 = Math.max(lightBottom, sectionY * 16), y1 = Math.min(top, sectionY * 16 + 15);
          for (int y = y0; y <= y1; y++) {
            layer:
            for (int z = z0; z <= z1; z++)
              for (int x = x0; x <= x1; x++)
                if (builtLight(section.getBlockState(x & 15, y & 15, z & 15))) {
                  builds.light(chunkX, chunkZ, y);
                  break layer;
                }
          }
        }
      }
    }
    return builds.bottom();
  }

  private static boolean builtLight(BlockState state) {
    // A waterlogged lantern still counts; lava and fire are ruled out by their ids.
    return state.getLightEmission() > 0 && BuildDepth.builtLight(blockPath(state));
  }

  private static String blockPath(BlockState state) {
    return BuiltInRegistries.BLOCK.getKey(state.getBlock()).getPath();
  }

  private static Path zoneHistoryPath() {
    return EXPLORATION.path.resolveSibling(EXPLORATION.path.getFileName() + ".zones");
  }

  static java.util.List<VisitedZones.Zone> visitedZones() {
    Minecraft mc = Minecraft.getInstance();
    trackExploration(mc, System.currentTimeMillis());
    if (mc.level == null || mc.player == null) return java.util.List.of();
    return EXPLORATION.zones.all();
  }

  static java.util.List<ZoneRanking.Suggestion> suggestedZones() {
    Minecraft mc = Minecraft.getInstance();
    trackExploration(mc, System.currentTimeMillis());
    if (mc.level == null || mc.player == null) return java.util.List.of();
    return ZoneRanking.rank(EXPLORATION.zones.all(), EXPLORATION.insights, 5);
  }

  /**
   * The stored radius when the player chose one; otherwise the zone's advisory radius once captures
   * described it.
   */
  private static int afkRadius(Minecraft mc, PairingClient.CaptureSettings settings) {
    int configured = settings.options().radius();
    boolean explicit = PairingClient.storedCaptureRadius();
    var player = mc.player;
    if (explicit || player == null || EXPLORATION.path == null) return configured;
    int x = player.blockPosition().getX(), z = player.blockPosition().getZ();
    var zone =
        new VisitedZones.Zone(
            Math.floorDiv(x, 64) * 64,
            Math.floorDiv(z, 64) * 64,
            EXPLORATION.zones.secondsAt(x, z));
    boolean informed = ZoneRanking.informed(zone, EXPLORATION.insights);
    double score = ZoneRanking.score(zone, EXPLORATION.insights);
    int radius = ZoneRanking.adaptiveRadius(configured, false, informed, score);
    LOGGER.info(
        "AFK radius from the zone: informed={}, score={}, radius={}", informed, score, radius);
    return radius;
  }

  private static Path insightsPath() {
    return EXPLORATION.path.resolveSibling(EXPLORATION.path.getFileName() + ".insights");
  }

  private static ZoneInsights readInsights() {
    try {
      return ZoneInsights.read(insightsPath());
    } catch (IOException | IllegalArgumentException error) {
      LOGGER.warn("Cannot read local zone insights; starting empty", error);
      return new ZoneInsights();
    }
  }

  /**
   * Keeps what a finished capture showed about each chunk, locally, and reports how much of it
   * changed.
   */
  private static ZoneInsights.Merge rememberChunks(
      int[] origin, java.util.List<dev.minemories.core.ChunkStats.Chunk> chunks) {
    if (EXPLORATION.path == null) return new ZoneInsights.Merge(0, 0, 0, 0);
    var merge = EXPLORATION.insights.merge(origin[0], origin[2], chunks);
    LOGGER.info(
        "Chunks seen by this capture: total={}, changed={}, new={}, creaturesMoved={}",
        merge.total(),
        merge.changed(),
        merge.fresh(),
        merge.creaturesMoved());
    sampleInhabitedTime(Minecraft.getInstance(), origin, chunks);
    return merge;
  }

  /**
   * In single player the integrated server knows how long each chunk was inhabited. It is read on
   * the server thread and only stored for chunks a capture just described; a remote server gives
   * nothing, and the signal stays unknown.
   */
  private static void sampleInhabitedTime(
      Minecraft mc, int[] origin, java.util.List<dev.minemories.core.ChunkStats.Chunk> chunks) {
    var server = mc.getSingleplayerServer();
    var level = mc.level;
    if (server == null || level == null || EXPLORATION.path == null) return;
    var insights = EXPLORATION.insights;
    var dimension = level.dimension();
    int baseX = Math.floorDiv(origin[0], 16), baseZ = Math.floorDiv(origin[2], 16);
    server.execute(
        () -> {
          var serverLevel = server.getLevel(dimension);
          if (serverLevel == null) return;
          java.util.List<long[]> found = new java.util.ArrayList<>();
          for (var chunk : chunks) {
            int x = baseX + chunk.chunkX(), z = baseZ + chunk.chunkZ();
            var loaded = serverLevel.getChunkSource().getChunkNow(x, z);
            if (loaded != null) found.add(new long[] {x, z, loaded.getInhabitedTime()});
          }
          mc.execute(
              () -> {
                if (insights != EXPLORATION.insights) return;
                for (long[] entry : found)
                  insights.inhabited((int) entry[0], (int) entry[1], entry[2]);
              });
        });
  }

  private static void saveExploration() {
    if (EXPLORATION.path == null) return;
    if (EXPLORATION.zonesWritable) {
      try {
        EXPLORATION.zones.save(zoneHistoryPath());
        EXPLORATION.insights.save(insightsPath());
      } catch (IOException error) {
        LOGGER.warn("Cannot persist local zone history", error);
      }
    }
    if (!EXPLORATION.writable) return;
    try {
      EXPLORATION.depth.save(EXPLORATION.path);
    } catch (IOException error) {
      LOGGER.warn("Cannot persist local exploration history", error);
    }
  }

  private static boolean playerMoved(LocalPlayer player) {
    boolean moved =
        !playerPositionKnown
            || player.getX() != lastPlayerX
            || player.getY() != lastPlayerY
            || player.getZ() != lastPlayerZ
            || player.getYRot() != lastPlayerYaw
            || player.getXRot() != lastPlayerPitch;
    lastPlayerX = player.getX();
    lastPlayerY = player.getY();
    lastPlayerZ = player.getZ();
    lastPlayerYaw = player.getYRot();
    lastPlayerPitch = player.getXRot();
    playerPositionKnown = true;
    return moved;
  }

  private static long lastSnapshotAt() {
    long stored = PairingClient.lastSnapshotAt();
    try {
      return Math.max(stored, Files.getLastModifiedTime(capturePath()).toMillis());
    } catch (IOException ignored) {
      return stored;
    }
  }

  static boolean hasSelection() {
    Minecraft mc = Minecraft.getInstance();
    return mc.level != null
        && selectionFirst != null
        && selectionSecond != null
        && selectionDimension == mc.level.dimension();
  }

  static Path capturePath() {
    return PairingClient.exportDirectory().resolve("capture.glb");
  }

  static Path latestCapturePath() {
    try {
      return CaptureHistory.latest(PairingClient.exportDirectory());
    } catch (IOException error) {
      throw new java.io.UncheckedIOException(error);
    }
  }

  private static int pair(String code) {
    if (!code.matches("\\d{6}")) {
      pairUsage();
      return 0;
    }
    say("minemories.chat.pairing");
    PairingClient.pair(code)
        .whenComplete(
            (message, error) ->
                Minecraft.getInstance()
                    .execute(
                        () -> {
                          if (error != null) {
                            tell(pairingError(error));
                            return;
                          }
                          say("minemories.chat.paired");
                          diagnosticsToast();
                        }));
    return 1;
  }

  private static int pairUsage() {
    say("minemories.chat.pair_usage", cmd("pair 123456"));
    return 0;
  }

  private static int uploadCapture() {
    Path capture = latestCapturePath();
    say("minemories.chat.sending");
    PairingClient.uploadCapture(capture)
        .whenComplete(
            (message, error) ->
                Minecraft.getInstance()
                    .execute(
                        () -> {
                          if (error == null) say("minemories.chat.memory_sent");
                          else tell(pairingError(error));
                        }));
    return 1;
  }

  static String pairingError(Throwable error) {
    Throwable cause = error;
    while (cause instanceof java.util.concurrent.CompletionException && cause.getCause() != null) {
      cause = cause.getCause();
    }
    return I18n.get("minemories.chat.error", cause.getMessage());
  }

  public static void renderSelection(PoseStack pose, Vec3 camera) {
    if (selectionFirst == null || selectionSecond == null) return;
    Minecraft mc = Minecraft.getInstance();
    if (mc.level == null || selectionDimension != mc.level.dimension()) return;
    double x1 = Math.min(selectionFirst.getX(), selectionSecond.getX());
    double y1 = Math.min(selectionFirst.getY(), selectionSecond.getY());
    double z1 = Math.min(selectionFirst.getZ(), selectionSecond.getZ());
    double x2 = Math.max(selectionFirst.getX(), selectionSecond.getX()) + 1;
    double y2 = Math.max(selectionFirst.getY(), selectionSecond.getY()) + 1;
    double z2 = Math.max(selectionFirst.getZ(), selectionSecond.getZ()) + 1;
    pose.pushPose();
    pose.translate(-camera.x, -camera.y, -camera.z);
    var buffers = mc.renderBuffers().bufferSource();
    VertexConsumer lines = buffers.getBuffer(RenderType.lines());
    LevelRenderer.renderLineBox(
        pose, lines, new AABB(x1, y1, z1, x2, y2, z2), 0.2f, 1f, 0.45f, 0.95f);
    pose.popPose();
    buffers.endBatch(RenderType.lines());
  }

  private static int selectCorner(boolean first) {
    Minecraft mc = Minecraft.getInstance();
    if (mc.level == null
        || mc.player == null
        || !(mc.hitResult instanceof BlockHitResult hit)
        || hit.getType() == HitResult.Type.MISS) {
      say("minemories.chat.select_aim", cmd(first ? "select first" : "select second"));
      return 0;
    }
    if (selectionDimension != null && selectionDimension != mc.level.dimension()) {
      selectionFirst = null;
      selectionSecond = null;
    }
    selectionDimension = mc.level.dimension();
    if (first) selectionFirst = hit.getBlockPos().immutable();
    else selectionSecond = hit.getBlockPos().immutable();
    say(
        first ? "minemories.chat.corner_first_set" : "minemories.chat.corner_second_set",
        hit.getBlockPos().toShortString());
    if (selectionFirst != null && selectionSecond != null) {
      long sizeX = Math.abs(selectionFirst.getX() - selectionSecond.getX()) + 1L;
      long sizeY = Math.abs(selectionFirst.getY() - selectionSecond.getY()) + 1L;
      long sizeZ = Math.abs(selectionFirst.getZ() - selectionSecond.getZ()) + 1L;
      say("minemories.chat.select_area", sizeX, sizeY, sizeZ, cmd("export selection"));
    }
    return 1;
  }

  private static int clearSelection() {
    selectionFirst = null;
    selectionSecond = null;
    selectionDimension = null;
    say("minemories.chat.select_cleared");
    return 1;
  }

  private static int selectionStatus() {
    String unset = I18n.get("minemories.chat.corner_unset");
    say(
        "minemories.chat.select_status",
        selectionFirst == null ? unset : selectionFirst.toShortString(),
        selectionSecond == null ? unset : selectionSecond.toShortString());
    if (selectionFirst == null || selectionSecond == null)
      say("minemories.chat.select_incomplete", cmd("select first"), cmd("select second"));
    return 1;
  }

  /** A plain, translated line in the chat: no technical detail (that goes to the log). */
  static void say(String key, Object... args) {
    tell(I18n.get(key, args));
  }

  /** A toast (like an advancement) saying diagnostics start with the connection, if they did. */
  static void diagnosticsToast() {
    Minecraft mc = Minecraft.getInstance();
    if (!PairingClient.diagnosticsOnInSettings()) return;
    net.minecraft.client.gui.components.toasts.SystemToast.addOrUpdate(
        mc.getToasts(),
        net.minecraft.client.gui.components.toasts.SystemToast.SystemToastId.PERIODIC_NOTIFICATION,
        Component.translatable("minemories.toast.connected"),
        Component.translatable("minemories.toast.diagnostics"));
  }

  private static void tell(String message) {
    Minecraft mc = Minecraft.getInstance();
    if (mc.player != null)
      mc.player.displayClientMessage(Component.literal("Minemories: " + message), false);
  }

  static int exportSelection() {
    if (!manualCaptureAllowed()) return 0;
    captureFailure =
        I18n.get(
            "minemories.chat.export_need_selection", cmd("select first"), cmd("select second"));
    var diagnostics = PairingClient.beginCaptureDiagnostics();
    try {
      int result = exportSelection(diagnostics);
      if (result == 1) diagnostics.captured(latestCapturePath());
      else diagnostics.success();
      return result;
    } catch (RuntimeException error) {
      diagnostics.failed(error);
      throw error;
    }
  }

  private static int exportSelection(DiagnosticsClient.Operation diagnostics) {
    Minecraft mc = Minecraft.getInstance();
    if (mc.level == null
        || selectionFirst == null
        || selectionSecond == null
        || selectionDimension != mc.level.dimension()) {
      say("minemories.chat.export_need_selection", cmd("select first"), cmd("select second"));
      return 0;
    }
    BlockPos min =
        new BlockPos(
            Math.min(selectionFirst.getX(), selectionSecond.getX()),
            Math.min(selectionFirst.getY(), selectionSecond.getY()),
            Math.min(selectionFirst.getZ(), selectionSecond.getZ()));
    BlockPos max =
        new BlockPos(
            Math.max(selectionFirst.getX(), selectionSecond.getX()),
            Math.max(selectionFirst.getY(), selectionSecond.getY()),
            Math.max(selectionFirst.getZ(), selectionSecond.getZ()));
    return exportBox(min, max, diagnostics, true);
  }

  /** The memory the player asked for with the size they configured. */
  static int exportManual() {
    return export(PairingClient.manualSize());
  }

  static int export(int radius) {
    return export(new ClientSettings.ManualSize(radius, 0, 0));
  }

  private static int export(ClientSettings.ManualSize size) {
    if (!manualCaptureAllowed()) return 0;
    captureFailure = I18n.get("minemories.chat.capture_failed");
    var diagnostics = PairingClient.beginCaptureDiagnostics();
    try {
      int result = export(size, diagnostics);
      if (result == 1) diagnostics.captured(latestCapturePath());
      else diagnostics.success();
      return result;
    } catch (RuntimeException error) {
      diagnostics.failed(error);
      throw error;
    }
  }

  private static int export(
      ClientSettings.ManualSize size, DiagnosticsClient.Operation diagnostics) {
    Minecraft mc = Minecraft.getInstance();
    var level = mc.level;
    var player = mc.player;
    if (level == null || player == null) return 0;
    BlockPos center = player.blockPosition();
    var bounds =
        CaptureBounds.around(
            center.getX(),
            center.getZ(),
            level.getMinBuildHeight(),
            size.up() > 0
                ? Math.min(level.getMaxBuildHeight(), center.getY() + size.up() + 1)
                : level.getMaxBuildHeight(),
            size.radius());
    trackExploration(mc, System.currentTimeMillis());
    int bottom = bounds.minY();
    if (size.down() > 0) {
      bottom = Math.max(bottom, center.getY() - size.down());
    } else if (!PairingClient.isFullHeightCapture()) {
      // Automatic depth: a few blocks below the lowest point the player reached in this area (or
      // below their feet when the area is new), never down to the lowest terrain around them.
      bottom =
          EXPLORATION.depth.captureBottom(
              bounds.minX(),
              bounds.maxX(),
              bounds.minZ(),
              bounds.maxZ(),
              Math.min(center.getY(), bounds.maxY()),
              bottom);
      // Then down through the builds that reach that cut (a cellar, a cave base), never to a
      // build far below with nothing in between.
      bottom = followBuilds(level, bounds, bottom);
    }
    saveExploration();
    bounds =
        new CaptureBounds(
            bounds.minX(), bottom, bounds.minZ(), bounds.maxX(), bounds.maxY(), bounds.maxZ());
    return exportBox(
        new BlockPos(bounds.minX(), bounds.minY(), bounds.minZ()),
        new BlockPos(bounds.maxX(), bounds.maxY(), bounds.maxZ()),
        diagnostics,
        false);
  }

  private static int exportBox(
      BlockPos min, BlockPos max, DiagnosticsClient.Operation diagnostics, boolean selection) {
    Minecraft mc = Minecraft.getInstance();
    var level = mc.level;
    var player = mc.player;
    if (level == null || player == null) return 0;
    long sx = (long) max.getX() - min.getX() + 1,
        sy = (long) max.getY() - min.getY() + 1,
        sz = (long) max.getZ() - min.getZ() + 1;
    diagnostics.capture(
        "manual",
        "memory",
        selection ? "selection" : "around",
        (int) Math.min(4096, Math.max(sx, sz) / 2));
    if (sx > 257 || sy > 1024 || sz > 257 || sx * sy * sz > 70_000_000L) {
      captureFailure = I18n.get("minemories.chat.too_large");
      tell(captureFailure);
      return 0;
    }
    BlockPos center =
        new BlockPos(
            (min.getX() + max.getX()) / 2,
            (min.getY() + max.getY()) / 2,
            (min.getZ() + max.getZ()) / 2);
    com.google.gson.JsonObject metadata = currentCaptureMetadata(center);
    identifyCapture(
        metadata,
        new CaptureBounds(min.getX(), min.getY(), min.getZ(), max.getX(), max.getY(), max.getZ()),
        selection);
    var scene = new CaptureSink.Legacy();
    var source = glbSource(metadata);
    scene.setSource(source[0], source[1], source[2], source[3]);
    if (metadata.has("minemoriesPlayerPosition")) {
      var position = metadata.getAsJsonArray("minemoriesPlayerPosition");
      scene.setPlayerPosition(
          position.get(0).getAsDouble(),
          position.get(1).getAsDouble(),
          position.get(2).getAsDouble());
    }
    SpriteAssets sprites = new SpriteAssets(null);
    RenderedModelCapture renderedModels = new RenderedModelCapture(scene, mc);
    Path output = capturePath();
    // capturePath resolves a file inside the configured export folder.
    Path outputDirectory = Objects.requireNonNull(output.getParent(), "Capture path has no parent");
    try {
      BlockEntityRenderDispatcher beRenderer = mc.getBlockEntityRenderDispatcher();
      beRenderer.prepare(level, mc.gameRenderer.getMainCamera(), captureHitResult(mc));
      var fluidView =
          new CaptureLevelView(
              level,
              new CaptureBounds(
                  min.getX(), min.getY(), min.getZ(), max.getX(), max.getY(), max.getZ()));
      var shell =
          openAir(
              mc,
              new CaptureBounds(
                  min.getX(), min.getY(), min.getZ(), max.getX(), max.getY(), max.getZ()),
              !selection);
      shell.settle();
      int blockCount = 0;
      // Chunk-major, like the progressive cursor, so each primitive keeps few chunk ranges.
      for (int chunkZ = Math.floorDiv(min.getZ(), 16) * 16; chunkZ <= max.getZ(); chunkZ += 16) {
        for (int chunkX = Math.floorDiv(min.getX(), 16) * 16; chunkX <= max.getX(); chunkX += 16) {
          for (int z = Math.max(chunkZ, min.getZ()); z <= Math.min(chunkZ + 15, max.getZ()); z++) {
            for (int x = Math.max(chunkX, min.getX());
                x <= Math.min(chunkX + 15, max.getX());
                x++) {
              if (!chunkLoaded(mc, x, z)) continue;
              int columnTop =
                  Math.min(max.getY(), level.getHeight(Heightmap.Types.WORLD_SURFACE, x, z) - 1);
              for (int y = min.getY(); y <= columnTop; y++) {
                blockCount +=
                    captureCell(
                        scene,
                        sprites,
                        renderedModels,
                        mc,
                        beRenderer,
                        fluidView,
                        new BlockPos(x, y, z),
                        min,
                        max,
                        center,
                        shell);
              }
            }
          }
        }
      }
      int entityCount = captureEntities(renderedModels, mc, min, max, center);
      VolumeCapture volumes =
          new VolumeCapture(
              ModVolumes.around(
                  level,
                  new CaptureBounds(
                      min.getX(), min.getY(), min.getZ(), max.getX(), max.getY(), max.getZ())),
              center);
      VolumeCapture.Walker walker = volumeWalker(sprites, renderedModels, mc);
      while (!volumes.done()) volumes.step(scene, walker);
      blockCount += volumes.blocks();
      entityCount += volumes.entities();
      if (volumes.volumes() > 0) LOGGER.info("Moving structures captured: {}", volumes.volumes());
      renderedModels.reportSkipped();
      if (!scene.hasGeometry()) {
        captureFailure = I18n.get("minemories.chat.no_blocks");
        tell(captureFailure);
        return 0;
      }
      Path saved =
          CaptureHistory.save(
              outputDirectory,
              Instant.parse(metadata.get("capturedAt").getAsString()),
              metadata.toString(),
              scene::write);
      rememberChunks(
          new int[] {center.getX(), center.getY(), center.getZ()},
          scene.chunkStats().snapshot(center.getX(), center.getY(), center.getZ()));
      LOGGER.info(
          "Memory saved: {} blocks, {} entities, {} materials, {}",
          blockCount,
          entityCount,
          scene.materialCount(),
          saved);
      say("minemories.chat.memory_saved");
    } catch (Exception e) {
      captureFailure = I18n.get("minemories.chat.error", e.getMessage());
      diagnostics.failed(e);
      GlbLimitException limit = glbLimit(e);
      if (limit == null) say("minemories.chat.memory_failed");
      else say(limitMessage(limit));
      LOGGER.error("Capture export failed", e);
      return 0;
    }
    return 1;
  }

  /** Too much geometry means a smaller area; any other limit means a less varied one. */
  static String limitMessage(GlbLimitException limit) {
    return switch (limit.limit()) {
      case "accessor-elements", "draw-elements", "geometry-bytes" ->
          "minemories.chat.memory_too_large";
      default -> "minemories.chat.memory_too_varied";
    };
  }

  /** The online limit a failed capture went over, if that is why it failed. */
  static GlbLimitException glbLimit(Throwable error) {
    for (Throwable cause = error; cause != null; cause = cause.getCause())
      if (cause instanceof GlbLimitException limit) return limit;
    return null;
  }

  static int captureCell(
      CaptureSink scene,
      SpriteAssets sprites,
      RenderedModelCapture renderedModels,
      Minecraft mc,
      BlockEntityRenderDispatcher beRenderer,
      CaptureLevelView fluidView,
      BlockPos pos,
      BlockPos min,
      BlockPos max,
      BlockPos center,
      CutBoundary.OpenAir shell)
      throws IOException {
    var level = Objects.requireNonNull(mc.level, "No capture level");
    int x = pos.getX(), y = pos.getY(), z = pos.getZ(), count = 0;
    int chunkX = CaptureSink.relativeChunk(x, center.getX()),
        chunkZ = CaptureSink.relativeChunk(z, center.getZ());
    BlockState state = level.getBlockState(pos);
    scene.classify(GlbCategory.TERRAIN, chunkX, chunkZ);
    boolean capped = captureCutFaces(scene, sprites, mc, state, pos, min, max, center, shell);
    if (state.isAir()) return 0;
    int lightEmission = state.getLightEmission();
    if (lightEmission >= 4) {
      // Map colors describe the block's minimap swatch and are
      // often dark brown/black for lamps. Use a useful light tint.
      String blockName = BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString();
      int lightColor =
          blockName.contains("soul")
              ? 0xA8DFFF
              : (blockName.contains("lava")
                      || blockName.contains("fire")
                      || blockName.contains("blaze"))
                  ? 0xFFFFD8
                  : 0xFFF0D0;
      scene.addPointLight(
          x - center.getX() + 0.5f,
          y - center.getY() + 0.5f,
          z - center.getZ() + 0.5f,
          lightColor,
          lightEmission);
    }
    BlockEntity blockEntity = level.getBlockEntity(pos);
    if (state.getRenderShape() == RenderShape.MODEL) {
      boolean full = state.canOcclude() && state.isCollisionShapeFullBlock(level, pos);
      scene.classify(full ? GlbCategory.TERRAIN : GlbCategory.DECOR, chunkX, chunkZ);
      String id = BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString();
      ClientPlatforms.current()
          .emitBlockModel(
              mc,
              state,
              blockEntity,
              new ClientPlatform.ModelRequest(pos, state.getSeed(pos), false),
              direction -> {
                if (direction == null) return true;
                BlockPos neighborPos = pos.relative(direction);
                boolean outside = outsideCapture(neighborPos, min, max);
                if (outside && capped && direction != Direction.UP) return false;
                return outside
                    || !chunkLoaded(mc, neighborPos.getX(), neighborPos.getZ())
                    || Block.shouldRenderFace(state, level, pos, direction, neighborPos);
              },
              captured -> {
                var quad = captured.baked();
                var direction = captured.cullFace();
                if (direction == null && capped && isCutQuad(quad, pos, min, max)) return;
                addQuad(
                    scene,
                    sprites,
                    mc,
                    state,
                    pos,
                    id,
                    captured,
                    x - center.getX(),
                    y - center.getY(),
                    z - center.getZ(),
                    false);
              });
      count++;
    }
    if (blockEntity != null && beRenderer.getRenderer(blockEntity) != null) {
      scene.classify(GlbCategory.BLOCK_ENTITIES, chunkX, chunkZ);
      captureBlockEntityRenderer(
          renderedModels,
          beRenderer,
          blockEntity,
          x - center.getX(),
          y - center.getY(),
          z - center.getZ());
      if (state.getRenderShape() != RenderShape.MODEL) count++;
    }
    FluidState fluid = state.getFluidState();
    if (!fluid.isEmpty()) {
      scene.classify(GlbCategory.FLUIDS, chunkX, chunkZ);
      captureFluid(scene, sprites, mc, pos, state, fluid, center, fluidView);
    }
    return count;
  }

  private static boolean outsideCapture(BlockPos pos, BlockPos min, BlockPos max) {
    return CutBoundary.outside(
        new CaptureBounds(min.getX(), min.getY(), min.getZ(), max.getX(), max.getY(), max.getZ()),
        pos.getX(),
        pos.getY(),
        pos.getZ());
  }

  private static boolean isCutQuad(BakedQuad quad, BlockPos pos, BlockPos min, BlockPos max) {
    float[] vertices = new float[12];
    int[] packed = quad.getVertices();
    for (int i = 0; i < 4; i++) {
      for (int axis = 0; axis < 3; axis++)
        vertices[i * 3 + axis] = Float.intBitsToFloat(packed[i * VERTEX_STRIDE + axis]);
    }
    for (Direction direction : Direction.values()) {
      if (direction == Direction.UP || !outsideCapture(pos.relative(direction), min, max)) continue;
      int axis = direction.getStepX() != 0 ? 0 : direction.getStepY() != 0 ? 1 : 2;
      float plane = direction.getStepX() + direction.getStepY() + direction.getStepZ() > 0 ? 1 : 0;
      if (CutBoundary.onPlane(vertices, axis, plane)) return true;
    }
    return false;
  }

  /**
   * Top block of the terrain in a column: the one MOTION_BLOCKING_NO_LEAVES stops at. That
   * heightmap is not sent to the client before Minecraft 1.21.2 and reads as the world floor there
   * (no cut face was ever drawn), so the walk starts from MOTION_BLOCKING, which is sent, and steps
   * down through leaves and whatever else the leafless heightmap skips. Returns floor - 1 at most.
   */
  static int terrainSurfaceY(net.minecraft.world.level.Level level, int x, int z, int floor) {
    var counts = Heightmap.Types.MOTION_BLOCKING_NO_LEAVES.isOpaque();
    var pos = new BlockPos.MutableBlockPos(x, 0, z);
    int y = level.getHeight(Heightmap.Types.MOTION_BLOCKING, x, z) - 1;
    while (y >= floor && !counts.test(level.getBlockState(pos.setY(y)))) y--;
    return y;
  }

  /** Block id of the cross-section faces that close the capture's sides and bottom. */
  private static final String CUT_BLOCK_ID = "minemories:cut";

  /**
   * The open air of the capture: sky, plus the player's own cells for an around-player capture (an
   * explicit selection counts the sky only). Cells of chunks not received count as solid.
   */
  static CutBoundary.OpenAir openAir(Minecraft mc, CaptureBounds bounds, boolean aroundPlayer) {
    var level = Objects.requireNonNull(mc.level, "No capture level");
    var pos = new BlockPos.MutableBlockPos();
    CutBoundary.Passable passable =
        (x, y, z) -> {
          if (!chunkLoaded(mc, x, z)) return false;
          BlockState state = level.getBlockState(pos.set(x, y, z));
          return !(state.canOcclude() && state.isCollisionShapeFullBlock(level, pos));
        };
    CutBoundary.Surface surface =
        (x, z) ->
            chunkLoaded(mc, x, z)
                ? level.getHeight(Heightmap.Types.WORLD_SURFACE, x, z) - 1
                : Integer.MAX_VALUE - 1;
    int[][] player = new int[0][];
    if (aroundPlayer && mc.player != null) {
      BlockPos feet = mc.player.blockPosition();
      player =
          new int[][] {
            {feet.getX(), feet.getY(), feet.getZ()}, {feet.getX(), feet.getY() + 1, feet.getZ()}
          };
    }
    return new CutBoundary.OpenAir(bounds, passable, surface, player);
  }

  /**
   * The block a seal looks like: the nearest opaque cube in the cell's column (the floor of a cave,
   * the rock around a pocket), else the rock of the dimension.
   */
  private static BlockState sealState(
      net.minecraft.world.level.Level level, BlockPos pos, BlockPos min, BlockPos max) {
    var probe = new BlockPos.MutableBlockPos();
    int row =
        CutBoundary.nearestSolid(
            pos.getY(),
            min.getY(),
            max.getY(),
            y -> {
              BlockState state = level.getBlockState(probe.set(pos.getX(), y, pos.getZ()));
              return state.canOcclude() && state.isCollisionShapeFullBlock(level, probe);
            });
    if (row != Integer.MIN_VALUE)
      return level.getBlockState(probe.set(pos.getX(), row, pos.getZ()));
    return switch (CutBoundary.fallback(level.dimension().location().toString(), pos.getY())) {
      case NETHERRACK -> Blocks.NETHERRACK.defaultBlockState();
      case END_STONE -> Blocks.END_STONE.defaultBlockState();
      case DEEPSLATE -> Blocks.DEEPSLATE.defaultBlockState();
      case STONE -> Blocks.STONE.defaultBlockState();
    };
  }

  /**
   * Seals a cut cell of air or fluid that the terrain encloses on the shell (a cave or a pool the
   * boundary slices through). Solid cells keep their own faces: they already close the capture.
   */
  private static boolean captureCutFaces(
      CaptureSink scene,
      SpriteAssets sprites,
      Minecraft mc,
      BlockState state,
      BlockPos pos,
      BlockPos min,
      BlockPos max,
      BlockPos center,
      CutBoundary.OpenAir shell)
      throws IOException {
    var level = Objects.requireNonNull(mc.level, "No capture level");
    boolean fluid = !state.getFluidState().isEmpty();
    if (!(state.isAir() || fluid) || !shell.enclosed(pos.getX(), pos.getY(), pos.getZ()))
      return false;
    boolean bothSides = CutBoundary.sealsBothSides(state.isAir(), fluid);
    BlockState cut = sealState(level, pos, min, max);
    // Own node, apart from the real blocks; the caller's classification comes back afterwards.
    scene.classify(
        GlbCategory.CUT,
        CaptureSink.relativeChunk(pos.getX(), center.getX()),
        CaptureSink.relativeChunk(pos.getZ(), center.getZ()));
    ClientPlatforms.current()
        .emitBlockModel(
            mc,
            cut,
            null,
            new ClientPlatform.ModelRequest(pos, 0, true),
            direction ->
                direction != null
                    && direction != Direction.UP
                    && outsideCapture(pos.relative(direction), min, max),
            captured -> {
              var quad = captured.baked();
              var direction = captured.cullFace();
              if (direction == null
                  || direction == Direction.UP
                  || !outsideCapture(pos.relative(direction), min, max)) return;
              addQuad(
                  scene,
                  sprites,
                  mc,
                  cut,
                  pos,
                  CUT_BLOCK_ID,
                  captured,
                  pos.getX() - center.getX(),
                  pos.getY() - center.getY(),
                  pos.getZ() - center.getZ(),
                  bothSides);
            });
    scene.classify(
        GlbCategory.TERRAIN,
        CaptureSink.relativeChunk(pos.getX(), center.getX()),
        CaptureSink.relativeChunk(pos.getZ(), center.getZ()));
    return true;
  }

  private static void addQuad(
      CaptureSink scene,
      SpriteAssets sprites,
      Minecraft mc,
      BlockState state,
      BlockPos pos,
      String blockId,
      ClientPlatform.ModelQuad captured,
      int x,
      int y,
      int z,
      boolean bothSides)
      throws IOException {
    BakedQuad quad = captured.baked();
    TextureAtlasSprite sprite = quad.getSprite();
    String imageKey = sprite.contents().name().toString();
    SpriteAsset asset = sprites.asset(sprite);
    int tint =
        quad.isTinted()
            ? mc.getBlockColors().getColor(state, mc.level, pos, quad.getTintIndex())
            : 0xFFFFFF;
    tint = VertexColors.blockTint(tint);
    int[] packed = quad.getVertices();
    // The renderer multiplies the colour baked into the vertices into the block tint.
    int argb = VertexColors.quadColor(captured.argb(), packed, VERTEX_STRIDE);
    tint = VertexColors.multiplyTint(tint, argb);
    float opacity = (argb >>> 24) / 255f;
    int alphaMode = captured.translucent() || opacity < 1 ? 2 : asset.alphaMode;
    int blockLight = 0;
    float[] xyz = new float[12], uv = new float[8];
    float ur = sprite.getU1() - sprite.getU0(), vr = sprite.getV1() - sprite.getV0();
    for (int vertex = 0; vertex < 4; vertex++) {
      int base = vertex * VERTEX_STRIDE;
      xyz[vertex * 3] = Float.intBitsToFloat(packed[base]) + x;
      xyz[vertex * 3 + 1] = Float.intBitsToFloat(packed[base + 1]) + y;
      xyz[vertex * 3 + 2] = Float.intBitsToFloat(packed[base + 2]) + z;
      float u = Float.intBitsToFloat(packed[base + 4]), v = Float.intBitsToFloat(packed[base + 5]);
      uv[vertex * 2] = ur == 0 ? 0 : (u - sprite.getU0()) / ur;
      uv[vertex * 2 + 1] = vr == 0 ? 0 : (v - sprite.getV0()) / vr;
      blockLight = Math.max(blockLight, (packed[base + 6] >>> 4) & 15);
    }
    float emission = captured.emissive() ? 1 : Math.max(state.getLightEmission(), blockLight) / 15f;
    // Materials are shared by look and named after the first block that uses them; cut faces keep
    // a material of their own so they stay "minemories:cut" whatever block was captured first.
    String key =
        (CUT_BLOCK_ID.equals(blockId) ? CUT_BLOCK_ID + "#" : "")
            + imageKey
            + "#"
            + String.format("%06x", tint & 0xFFFFFF)
            + "#"
            + emission
            + "#"
            + alphaMode
            + "#"
            + opacity;
    // Materials are single-sided: the inside of an empty cell's seal is a second, reversed quad.
    float[] backXyz = bothSides ? new float[12] : null, backUv = bothSides ? new float[8] : null;
    if (bothSides) CutBoundary.reverse(xyz, uv, backXyz, backUv);
    scene.addQuad(
        key,
        blockId + " / " + imageKey,
        imageKey,
        asset.png,
        tint,
        alphaMode,
        emission,
        opacity,
        xyz,
        uv);
    if (!bothSides) return;
    scene.addQuad(
        key,
        blockId + " / " + imageKey,
        imageKey,
        asset.png,
        tint,
        alphaMode,
        emission,
        opacity,
        backXyz,
        backUv);
  }

  private static void captureFluid(
      CaptureSink scene,
      SpriteAssets sprites,
      Minecraft mc,
      BlockPos pos,
      BlockState block,
      FluidState fluid,
      BlockPos center,
      CaptureLevelView fluidView)
      throws IOException {
    TextureAtlasSprite[] fluidSprites = ClientPlatforms.current().fluidSprites(mc, pos, fluid);
    if (fluidSprites == null || fluidSprites.length == 0 || fluidSprites[0] == null) return;
    FluidVertexConsumer consumer = new FluidVertexConsumer();
    mc.getBlockRenderer().renderLiquid(pos, fluidView, consumer, block, fluid);
    int tint = ClientPlatforms.current().fluidTint(mc, pos, fluid);
    if ((tint & 0xFFFFFF) == 0) tint = 0xFFFFFFFF;
    float opacity =
        fluid.is(FluidTags.WATER) ? 0.72f : Math.max(0.65f, ((tint >>> 24) & 255) / 255f);
    float emission = block.getLightEmission() / 15f;
    String fluidId = BuiltInRegistries.FLUID.getKey(fluid.getType()).toString();
    int sectionX = pos.getX() & ~15, sectionY = pos.getY() & ~15, sectionZ = pos.getZ() & ~15;
    for (int q = 0; q + 3 < consumer.vertices.size(); q += 4) {
      FluidVertex[] quad = {
        consumer.vertices.get(q),
        consumer.vertices.get(q + 1),
        consumer.vertices.get(q + 2),
        consumer.vertices.get(q + 3)
      };
      TextureAtlasSprite sprite = selectFluidSprite(fluidSprites, quad);
      if (sprite == null) sprite = fluidSprites[0];
      String imageKey = sprite.contents().name().toString();
      SpriteAsset asset = sprites.asset(sprite);
      float[] xyz = new float[12], uv = new float[8];
      float ur = sprite.getU1() - sprite.getU0(), vr = sprite.getV1() - sprite.getV0();
      for (int v = 0; v < 4; v++) {
        FluidVertex vertex = quad[v];
        xyz[v * 3] = sectionX + vertex.x - center.getX();
        xyz[v * 3 + 1] = sectionY + vertex.y - center.getY();
        xyz[v * 3 + 2] = sectionZ + vertex.z - center.getZ();
        uv[v * 2] = ur == 0 ? 0 : (vertex.u - sprite.getU0()) / ur;
        uv[v * 2 + 1] = vr == 0 ? 0 : (vertex.v - sprite.getV0()) / vr;
      }
      String key =
          "fluid#" + fluidId + "#" + imageKey + "#" + String.format("%06x", tint & 0xFFFFFF);
      scene.addQuad(
          key,
          fluidId + " / " + imageKey,
          imageKey,
          asset.png,
          tint & 0xFFFFFF,
          2,
          emission,
          opacity,
          xyz,
          uv);
    }
  }

  private static TextureAtlasSprite selectFluidSprite(
      TextureAtlasSprite[] sprites, FluidVertex[] vertices) {
    for (TextureAtlasSprite sprite : sprites) {
      if (sprite == null) continue;
      boolean inside = true;
      for (FluidVertex vertex : vertices) {
        if (vertex.u < sprite.getU0() - 0.0001f
            || vertex.u > sprite.getU1() + 0.0001f
            || vertex.v < sprite.getV0() - 0.0001f
            || vertex.v > sprite.getV1() + 0.0001f) {
          inside = false;
          break;
        }
      }
      if (inside) return sprite;
    }
    return null;
  }

  private static void captureBlockEntityRenderer(
      RenderedModelCapture capture,
      BlockEntityRenderDispatcher dispatcher,
      BlockEntity blockEntity,
      int x,
      int y,
      int z) {
    var typeId = BuiltInRegistries.BLOCK_ENTITY_TYPE.getKey(blockEntity.getType());
    if (typeId == null) throw new IllegalStateException("Unregistered block entity type");
    var buffers =
        capture.buffers(typeId.toString(), blockEntity.getBlockState().getLightEmission() / 15f);
    PoseStack pose = new PoseStack();
    pose.translate(x, y, z);
    CaptureRenderScope.render(
        () -> {
          FlywheelCaptureBridge.verify(blockEntity.getLevel());
          drawBlockEntity(dispatcher, blockEntity, pose, buffers);
          buffers.finish();
        });
  }

  /**
   * BlockEntityRenderDispatcher.render without its distance check: the dispatcher skips a block
   * entity further from the camera than its renderer's view distance (64 blocks by default), which
   * dropped chests, signs and machine parts from captures wider or deeper than that. The rest is
   * what the dispatcher does: a renderer, a block entity valid for its block, the light at its
   * position, no overlay.
   */
  private static void drawBlockEntity(
      BlockEntityRenderDispatcher dispatcher,
      BlockEntity blockEntity,
      PoseStack pose,
      RenderedModelCapture.Buffers buffers) {
    var renderer = dispatcher.getRenderer(blockEntity);
    var level = blockEntity.getLevel();
    if (renderer == null
        || level == null
        || !blockEntity.getType().isValid(blockEntity.getBlockState())) return;
    renderer.render(
        blockEntity,
        1f,
        pose,
        buffers,
        LevelRenderer.getLightColor(level, blockEntity.getBlockPos()),
        OverlayTexture.NO_OVERLAY);
  }

  static net.minecraft.world.phys.HitResult captureHitResult(Minecraft mc) {
    var result = mc.hitResult;
    if (result != null) return result;
    var position = mc.gameRenderer.getMainCamera().getPosition();
    return net.minecraft.world.phys.BlockHitResult.miss(
        position, Direction.UP, BlockPos.containing(position));
  }

  static int captureEntities(
      RenderedModelCapture capture, Minecraft mc, BlockPos min, BlockPos max, BlockPos center)
      throws IOException {
    var level = Objects.requireNonNull(mc.level, "No capture level");
    var dispatcher = mc.getEntityRenderDispatcher();
    dispatcher.prepare(
        level,
        mc.gameRenderer.getMainCamera(),
        Objects.requireNonNull(mc.getCameraEntity(), "No capture camera entity"));
    CaptureBounds bounds =
        new CaptureBounds(min.getX(), min.getY(), min.getZ(), max.getX(), max.getY(), max.getZ());
    int count = 0;
    for (Entity entity : level.entitiesForRendering()) {
      if (entity.isRemoved()
          || entity.isInvisible()
          || !bounds.containsEntity(entity.getX(), entity.getY(), entity.getZ())
          || !chunkLoaded(mc, entity.getBlockX(), entity.getBlockZ())) continue;
      if (++count > 2048)
        throw new IOException("Too many entities in this capture. Shrink the area.");
      captureEntity(capture, mc, entity, center);
    }
    return count;
  }

  static void captureEntity(
      RenderedModelCapture capture, Minecraft mc, Entity entity, BlockPos center) {
    var level = Objects.requireNonNull(mc.level, "No capture level");
    var dispatcher = mc.getEntityRenderDispatcher();
    dispatcher.prepare(
        level,
        mc.gameRenderer.getMainCamera(),
        Objects.requireNonNull(mc.getCameraEntity(), "No capture camera entity"));
    var renderer = dispatcher.getRenderer(entity);
    capture.classify(
        GlbCategory.ENTITIES,
        CaptureSink.relativeChunk(entity.getBlockX(), center.getX()),
        CaptureSink.relativeChunk(entity.getBlockZ(), center.getZ()));
    var buffers =
        capture.buffers(BuiltInRegistries.ENTITY_TYPE.getKey(entity.getType()).toString(), 0f);
    Vec3 offset = renderer.getRenderOffset(entity, 1f);
    PoseStack pose = new PoseStack();
    pose.translate(
        entity.getX() - center.getX() + offset.x,
        entity.getY() - center.getY() + offset.y,
        entity.getZ() - center.getZ() + offset.z);
    // Create 0.5 draws a contraption's blocks in a level pass, not from its entity renderer
    // (CreateContraptions). Contraption renderers have no render offset.
    double x = entity.getX() - center.getX();
    double y = entity.getY() - center.getY();
    double z = entity.getZ() - center.getZ();
    // The model and its layers freeze at the latest client tick. Dispatcher-only shadows,
    // flames, hitboxes and nameplate text are not part of the memory geometry.
    CaptureRenderScope.render(
        () -> {
          FlywheelCaptureBridge.verify(level);
          var contraption = CreateContraptions.prepare(entity, level, x, y, z);
          renderer.render(
              entity,
              entity.getYRot(),
              1f,
              pose,
              buffers,
              dispatcher.getPackedLightCoords(entity, 1f));
          buffers.finish();
          if (contraption.present())
            captureContraptionBody(capture, mc, entity, center, contraption);
        });
  }

  /**
   * A Create 0.5 contraption's assembled blocks (windmill sails, machines on a bearing, train
   * bodies): its renderer leaves them to a pass of their own. Filed with the machines, not the
   * creatures, so hiding creatures in the viewer keeps the windmills. Runs inside the entity's
   * render scope, while Create's matrices are still at the capture pose.
   */
  private static void captureContraptionBody(
      RenderedModelCapture capture,
      Minecraft mc,
      Entity entity,
      BlockPos center,
      CreateContraptions.Body contraption) {
    capture.classify(
        GlbCategory.BLOCK_ENTITIES,
        CaptureSink.relativeChunk(entity.getBlockX(), center.getX()),
        CaptureSink.relativeChunk(entity.getBlockZ(), center.getZ()));
    var buffers = capture.buffers("create:contraption", 0f);
    PoseStack pose = new PoseStack();
    pose.translate(
        entity.getX() - center.getX(),
        entity.getY() - center.getY(),
        entity.getZ() - center.getZ());
    contraption.draw(
        RenderType.chunkBufferLayers(),
        layer -> buffers.getBuffer((RenderType) layer),
        pose,
        buffers,
        mc.getBlockRenderer());
    buffers.finish();
  }

  /** The terrain and entity code, as the walker of the capture's detached volumes. */
  static VolumeCapture.Walker volumeWalker(
      SpriteAssets sprites, RenderedModelCapture models, Minecraft mc) {
    var level = Objects.requireNonNull(mc.level, "No capture level");
    return new VolumeCapture.Walker() {
      private CaptureVolume walked;
      private CaptureLevelView view;
      private CutBoundary.OpenAir sky;
      private BlockPos min, max;

      @Override
      public Iterable<Entity> entities() {
        return level.entitiesForRendering();
      }

      @Override
      public Entity entity(int id) {
        return level.getEntity(id);
      }

      @Override
      public int cell(CaptureSink placed, CaptureVolume volume, BlockPos pos, BlockPos origin)
          throws IOException {
        if (volume != walked) {
          CaptureBounds cells = volume.cells();
          walked = volume;
          view = new CaptureLevelView(level, cells);
          // A volume is captured whole, like an entity: the box's cut faces never seal it.
          sky = CutBoundary.OpenAir.sky(cells);
          min = new BlockPos(cells.minX(), cells.minY(), cells.minZ());
          max = new BlockPos(cells.maxX(), cells.maxY(), cells.maxZ());
        }
        int[] blocks = new int[1];
        models.through(
            placed,
            () ->
                blocks[0] =
                    captureCell(
                        placed,
                        sprites,
                        models,
                        mc,
                        mc.getBlockEntityRenderDispatcher(),
                        view,
                        pos,
                        min,
                        max,
                        origin,
                        sky));
        return blocks[0];
      }

      @Override
      public void entity(CaptureSink placed, Entity entity, BlockPos origin) throws IOException {
        models.through(placed, () -> captureEntity(models, mc, entity, origin));
      }
    };
  }

  private static class FluidVertexConsumer implements VertexConsumer {
    final java.util.ArrayList<FluidVertex> vertices = new java.util.ArrayList<>();
    private FluidVertex current;

    @Override
    public VertexConsumer addVertex(float x, float y, float z) {
      current = new FluidVertex(x, y, z);
      vertices.add(current);
      return this;
    }

    @Override
    public VertexConsumer setColor(int r, int g, int b, int a) {
      return this;
    }

    @Override
    public VertexConsumer setUv(float u, float v) {
      current.u = u;
      current.v = v;
      return this;
    }

    @Override
    public VertexConsumer setUv1(int u, int v) {
      return this;
    }

    @Override
    public VertexConsumer setUv2(int u, int v) {
      return this;
    }

    @Override
    public VertexConsumer setLight(int light) {
      return this;
    }

    @Override
    public VertexConsumer setNormal(float x, float y, float z) {
      return this;
    }
  }

  private static final class FluidVertex {
    final float x, y, z;
    float u, v;

    FluidVertex(float x, float y, float z) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
  }

  static final class SpriteAssets {
    private final Map<String, SpriteAsset> values = new LinkedHashMap<>();
    private final CapturePixels pixelCopies;

    SpriteAssets(CapturePixels pixelCopies) {
      this.pixelCopies = pixelCopies;
    }

    SpriteAsset asset(TextureAtlasSprite sprite) throws IOException {
      String key = sprite.contents().name().toString();
      SpriteAsset existing = values.get(key);
      if (existing != null) return existing;
      SpriteAsset result = new SpriteAsset(sprite, pixelCopies);
      values.put(key, result);
      return result;
    }
  }

  private static final class SpriteAsset {
    final byte[] png;
    final int alphaMode;

    SpriteAsset(TextureAtlasSprite sprite, CapturePixels pixelCopies) throws IOException {
      if (pixelCopies != null) {
        pixelCopies.sprite(sprite);
        png = new byte[0];
        alphaMode = 0;
        return;
      }
      BufferedImage image =
          new BufferedImage(
              sprite.contents().width(), sprite.contents().height(), BufferedImage.TYPE_INT_ARGB);
      boolean transparent = false;
      long partial = 0, visible = 0;
      for (int py = 0; py < image.getHeight(); py++)
        for (int px = 0; px < image.getWidth(); px++) {
          int pixel = ClientPlatforms.current().spritePixel(sprite, px, py), alpha = pixel >>> 24;
          transparent |= alpha == 0;
          if (alpha != 0) visible++;
          if (alpha != 0 && alpha != 255) partial++;
          image.setRGB(
              px,
              py,
              (alpha << 24)
                  | ((pixel & 255) << 16)
                  | (pixel & 0x0000FF00)
                  | ((pixel >>> 16) & 255));
        }
      alphaMode = RenderedTexture.alphaMode(transparent, partial, visible);
      ByteArrayOutputStream bytes = new ByteArrayOutputStream();
      ImageIO.write(image, "png", bytes);
      png = bytes.toByteArray();
    }
  }
}
