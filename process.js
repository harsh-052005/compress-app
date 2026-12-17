self.onmessage = async ({ data: { file, video, duration, o } }) => {
  try {
    postMessage({
      blob: await (video ? movie(file, duration, o) : photo(file, o)),
    });
  } catch (e) {
    postMessage({ error: e.message || "Unsupported file" });
  }
};
async function photo(file, o) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(o.width ? o.width / bitmap.width : o.scale / 100, 1);
  const w = Math.max(1, Math.round(bitmap.width * scale)),
    h = Math.max(1, Math.round(bitmap.height * scale));
  if (w * h > 48000000) throw Error("Choose a smaller resolution.");
  let type =
    o.image === "Original" ? file.type : "image/" + o.image.toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp", "image/avif"].includes(type))
    type = "image/jpeg";
  const c = new OffscreenCanvas(w, h),
    ctx = c.getContext("2d");
  if (type === "image/jpeg") {
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, w, h);
  }
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  if (type === "image/png") {
    const png = await import("./codecs/squoosh_oxipng.js");
    await png.default();
    return new Blob(
      [
        png.optimise_raw(
          ctx.getImageData(0, 0, w, h).data,
          w,
          h,
          2,
          false,
          false,
        ),
      ],
      { type },
    );
  }
  const avif = type === "image/avif" ? await import("./codecs/avif.js") : null;
  const pixels = avif && ctx.getImageData(0, 0, w, h);
  async function encode(q) {
    const blob = avif
      ? new Blob([await avif.default(pixels, { quality: q, speed: 8 })], {
          type,
        })
      : await c.convertToBlob({ type, quality: q / 100 });
    if (blob.type !== type)
      throw Error("Output format unavailable in this browser.");
    return blob;
  }
  let result = await encode(o.quality);
  const limit = o.target * 1024;
  if (limit && result.size > limit && type !== "image/png") {
    let l = 1,
      r = o.quality - 1;
    while (l <= r) {
      const q = (l + r) >> 1,
        b = await encode(q);
      if (b.size <= limit) {
        result = b;
        l = q + 1;
      } else {
        if (b.size < result.size) result = b;
        r = q - 1;
      }
    }
  }
  return result;
}
async function movie(file, duration, o) {
  let core;
  if (new URL(location.href).searchParams.has("hosted")) {
    const url =
      "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.";
    async function load(ext, integrity) {
      const res = await fetch(url + ext, {
        integrity,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (!res.ok)
        throw Error("Video engine unavailable. Check your connection.");
      return res.arrayBuffer();
    }
    const [script, wasmBinary] = await Promise.all([
      load(
        "js",
        "sha384-sKfkiFtvUk+vexk+0EUhEh366190/4WpgUAsUvaxEfyg7+E1Zt5Y5hrsU808g8Q9",
      ),
      load(
        "wasm",
        "sha384-U1VDhkPYrM3wTCT4/vjSpSsKqG/UjljYrYCI4hBSJ02svbCkxuCi6U6u/peg5vpW",
      ),
    ]);
    const src = URL.createObjectURL(
      new Blob([script], { type: "text/javascript" }),
    );
    try {
      importScripts(src);
    } finally {
      URL.revokeObjectURL(src);
    }
    core = await createFFmpegCore({
      wasmBinary,
      mainScriptUrlOrBlob:
        url + "js#" + btoa(JSON.stringify({ wasmURL: url + "wasm" })),
    });
  } else {
    importScripts("/codecs/ffmpeg-core.js");
    core = await createFFmpegCore({
      mainScriptUrlOrBlob:
        location.origin +
        "/codecs/ffmpeg-core.js#" +
        btoa(
          JSON.stringify({
            wasmURL: location.origin + "/codecs/ffmpeg-core.wasm",
          }),
        ),
    });
  }
  core.setProgress(({ progress }) => {
    if (progress >= 0 && progress <= 1)
      postMessage({ progress: Math.floor(progress * 100) });
  });
  const ext = o.video.toLowerCase(),
    gif = ext === "gif",
    mp4 = ext === "mp4";
  core.FS.writeFile("media", new Uint8Array(await file.arrayBuffer()));
  const filters = [];
  if (o.fps || gif) filters.push("fps=" + (o.fps || 12));
  filters.push(
    "scale=-2:trunc(min(ih\\," + (o.height || (gif ? 480 : 4320)) + ")/2)*2",
  );
  const rate =
    o.target && duration
      ? Math.max(64, Math.round((o.target * 8.192) / duration - o.audio))
      : 0;
  const args = [
    "-protocol_whitelist",
    "file",
    "-f",
    /webm$/i.test(file.name) ? "matroska" : "mov",
    "-i",
    "media",
    "-vf",
    filters.join(","),
    "-map_metadata",
    o.strip ? "-1" : "0",
  ];
  if (!gif)
    args.push(
      "-c:v",
      mp4 ? "libx264" : "libvpx",
      "-pix_fmt",
      "yuv420p",
      ...(mp4
        ? ["-preset", "veryfast"]
        : ["-deadline", "realtime", "-cpu-used", "6"]),
      ...(rate
        ? ["-b:v", rate + "k"]
        : [
            "-crf",
            String(Math.round(45 - o.quality * 0.28)),
            ...(mp4 ? [] : ["-b:v", "1M"]),
          ]),
      ...(o.audio
        ? ["-c:a", mp4 ? "aac" : "libopus", "-b:a", o.audio + "k"]
        : ["-an"]),
    );
  if (core.exec(...args, "out." + ext) !== 0)
    throw Error("Could not encode this video. Try MP4 or a shorter clip.");
  return new Blob([core.FS.readFile("out." + ext)], {
    type: gif ? "image/gif" : "video/" + ext,
  });
}
