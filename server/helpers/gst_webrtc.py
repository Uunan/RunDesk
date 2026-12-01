#!/usr/bin/env python3
"""Multi-engine GStreamer X11 video streamer for TamgaVDesktop.

Supports WebRTC (x264, x264-damage, vp8, vp9, openh264, hybrid+DataChannel),
low-latency MSE fMP4 (stdout binary), and raw Annex-B WebCodecs (I420 / Y444).
"""

import ctypes
import json
import os
import struct
import sys
import threading
import time

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC  # noqa: E402

PACKET_MSE_CHUNK = 0x05
PACKET_WEBCODECS_CHUNK = 0x06


class _XEvent(ctypes.Union):
    _fields_ = [("type", ctypes.c_int), ("pad", ctypes.c_long * 24)]


class _XDamageGate:
    """Thread-local non-blocking XDamage listener attached to ximagesrc pad probe."""

    def __init__(self, display: str, idle_sec: float = 0.35, keepalive_sec: float = 0.50):
        self.display_name = display.encode("utf-8")
        self.idle_sec = idle_sec
        self.keepalive_sec = keepalive_sec
        self.dpy = None
        self.damage = 0
        self.libX11 = None
        self.libXdmg = None
        self.ev = _XEvent()
        self.init_tried = False
        self.force_until = time.monotonic() + 1.5
        self.last_active = time.monotonic()
        self.last_sent = time.monotonic()

    def _ensure_init(self) -> bool:
        if self.init_tried:
            return bool(self.dpy and self.damage)
        self.init_tried = True
        try:
            self.libX11 = ctypes.CDLL("libX11.so.6")
            self.libXdmg = ctypes.CDLL("libXdamage.so.1")
            self.libX11.XOpenDisplay.argtypes = [ctypes.c_char_p]
            self.libX11.XOpenDisplay.restype = ctypes.c_void_p
            self.libX11.XCloseDisplay.argtypes = [ctypes.c_void_p]
            self.libX11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
            self.libX11.XDefaultRootWindow.restype = ctypes.c_ulong
            self.libX11.XPending.argtypes = [ctypes.c_void_p]
            self.libX11.XPending.restype = ctypes.c_int
            self.libX11.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.POINTER(_XEvent)]
            self.libX11.XFlush.argtypes = [ctypes.c_void_p]
            self.libXdmg.XDamageCreate.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int]
            self.libXdmg.XDamageCreate.restype = ctypes.c_ulong
            self.libXdmg.XDamageSubtract.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
            self.libXdmg.XDamageDestroy.argtypes = [ctypes.c_void_p, ctypes.c_ulong]

            self.dpy = self.libX11.XOpenDisplay(self.display_name)
            if self.dpy:
                root = self.libX11.XDefaultRootWindow(self.dpy)
                self.damage = self.libXdmg.XDamageCreate(self.dpy, root, 0)  # XDamageReportRawRectangles=0 / NonEmpty=1
                if not self.damage:
                    self.damage = self.libXdmg.XDamageCreate(self.dpy, root, 1)
                self.libX11.XFlush(self.dpy)
        except Exception:
            self.dpy = None
            self.damage = 0
        return bool(self.dpy and self.damage)

    def should_pass(self) -> bool:
        now = time.monotonic()
        if not self._ensure_init():
            return True
        try:
            changed = False
            while self.libX11.XPending(self.dpy) > 0:
                self.libX11.XNextEvent(self.dpy, ctypes.byref(self.ev))
                changed = True
            if changed:
                self.libXdmg.XDamageSubtract(self.dpy, self.damage, 0, 0)
                self.libX11.XFlush(self.dpy)
                self.last_active = now
                self.last_sent = now
                return True
        except Exception:
            return True

        if now < self.force_until or (now - self.last_active) < self.idle_sec:
            self.last_sent = now
            return True
        if (now - self.last_sent) >= self.keepalive_sec:
            self.last_sent = now
            return True
        return False

    def poke(self) -> None:
        self.force_until = time.monotonic() + 1.0

    def close(self) -> None:
        try:
            if self.dpy and self.damage and self.libXdmg:
                self.libXdmg.XDamageDestroy(self.dpy, self.damage)
            if self.dpy and self.libX11:
                self.libX11.XCloseDisplay(self.dpy)
        except Exception:
            pass
        self.dpy = None
        self.damage = 0


def emit_json(obj: dict) -> None:
    try:
        sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    total = 0
    length = len(data)
    while total < length:
        written = os.write(fd, view[total:])
        if written <= 0:
            raise OSError("short write")
        total += written


class GstStreamRunner:
    def __init__(
        self,
        display: str,
        width: int,
        height: int,
        fps: int,
        bitrate_kbps: int,
        off_x: int,
        off_y: int,
        mode: str = "webrtc-x264",
        pulse_sink: str = "",
    ):
        self.display = display
        self.width = max(240, int(width) & ~1)
        self.height = max(180, int(height) & ~1)
        self.fps = max(15, min(60, int(fps)))
        self.bitrate_kbps = max(800, min(10000, int(bitrate_kbps)))
        self.off_x = max(0, int(off_x))
        self.off_y = max(0, int(off_y))
        self.mode = mode or "webrtc-x264"
        self.pulse_sink = pulse_sink.strip()
        self.is_binary_mode = self.mode in ("mse-fmp4", "webcodecs-h264", "webcodecs-h264-444")
        self.out_fd = sys.stdout.fileno()
        self.out_lock = threading.Lock()
        self.pipe = None
        self.webrtc = None
        self.dc = None
        self.enc_elem = None
        self.damage_gate = None
        self.loop = GLib.MainLoop()

        # State for atomic ISO-BMFF fragment assembly in mse-fmp4 mode
        self._mse_init_sent = False
        self._mse_init_buf = bytearray()
        self._mse_frag_buf = bytearray()
        self._mse_expected_frag_len = 0

    def _emit_binary_packet(self, payload: bytes) -> None:
        pkt = struct.pack(">I", len(payload)) + payload
        with self.out_lock:
            try:
                write_all(self.out_fd, pkt)
            except Exception:
                pass

    def _build_capture_prefix(self, use_damage: bool, fmt: str = "I420") -> str:
        endx = self.off_x + self.width - 1
        endy = self.off_y + self.height - 1
        dmg = "1" if use_damage else "0"
        return (
            f"ximagesrc name=xsrc display-name={self.display} use-damage={dmg} show-pointer=false "
            f"startx={self.off_x} starty={self.off_y} endx={endx} endy={endy} ! "
            f"video/x-raw,framerate={self.fps}/1 ! "
            f"queue max-size-buffers=1 leaky=downstream ! "
            f"videoconvert n-threads=4 ! video/x-raw,format={fmt} ! "
            f"queue max-size-buffers=1 leaky=downstream ! "
        )

    def _build_encoder_and_sink(self) -> str:
        kbps = self.bitrate_kbps
        bps = kbps * 1000
        fps = self.fps
        m = self.mode

        if m == "mse-fmp4":
            return (
                self._build_capture_prefix(False, "I420")
                + f"x264enc name=enc tune=zerolatency speed-preset=ultrafast sliced-threads=true threads=4 "
                f"vbv-buf-capacity=60 bitrate={kbps} key-int-max={max(15, fps // 2)} bframes=0 aud=false ! "
                f"video/x-h264,profile=constrained-baseline ! "
                f"h264parse ! "
                f"mp4mux streamable=true fragment-duration=17 ! "
                f"appsink name=sink emit-signals=true sync=false drop=false"
            )

        if m in ("webcodecs-h264", "webcodecs-h264-444"):
            is_444 = m == "webcodecs-h264-444"
            fmt = "Y444" if is_444 else "I420"
            prof = "high-4:4:4" if is_444 else "constrained-baseline"
            return (
                self._build_capture_prefix(False, fmt)
                + f"x264enc name=enc tune=zerolatency speed-preset=ultrafast sliced-threads=true threads=4 "
                f"vbv-buf-capacity=80 bitrate={kbps} key-int-max={fps} bframes=0 aud=false ! "
                f"video/x-h264,profile={prof},stream-format=byte-stream,alignment=au ! "
                f"h264parse config-interval=-1 ! "
                f"appsink name=sink emit-signals=true sync=false drop=false"
            )

        # WebRTC pipelines (all keep leaky queue strictly BEFORE encoder, never after rtppay)
        use_damage = m == "webrtc-x264-damage"
        prefix = self._build_capture_prefix(use_damage, "I420")

        if m in ("webrtc-x264",):
            enc_rtp = (
                f"x264enc name=enc tune=zerolatency speed-preset=ultrafast sliced-threads=true threads=4 "
                f"vbv-buf-capacity=80 bitrate={kbps} key-int-max={fps} bframes=0 aud=false ! "
                f"video/x-h264,profile=constrained-baseline ! "
                f"rtph264pay config-interval=-1 aggregate-mode=zero-latency pt=96 ! "
                f"application/x-rtp,media=video,encoding-name=H264,payload=96 ! "
            )
        elif m in ("webrtc-hybrid", "webrtc-hybrid-x264", "webrtc-hybrid-gate"):
            enc_rtp = (
                f"x264enc name=enc tune=zerolatency speed-preset=ultrafast sliced-threads=true threads=4 "
                f"vbv-buf-capacity=33 bitrate={kbps} key-int-max={fps} bframes=0 aud=false "
                f'option-string="rc-lookahead=0:sync-lookahead=0:scenecut=0:ref=1" ! '
                f"video/x-h264,profile=constrained-baseline ! "
                f"rtph264pay config-interval=-1 aggregate-mode=zero-latency pt=96 ! "
                f"application/x-rtp,media=video,encoding-name=H264,payload=96 ! "
            )
        elif m == "webrtc-x264-damage":
            enc_rtp = (
                f"x264enc name=enc tune=zerolatency speed-preset=ultrafast intra-refresh=true sliced-threads=true threads=4 "
                f"vbv-buf-capacity=50 bitrate={kbps} key-int-max={fps} bframes=0 aud=false ! "
                f"video/x-h264,profile=constrained-baseline ! "
                f"rtph264pay config-interval=-1 aggregate-mode=zero-latency pt=96 ! "
                f"application/x-rtp,media=video,encoding-name=H264,payload=96 ! "
            )
        elif m in ("webrtc-vp8", "webrtc-hybrid-vp8"):
            enc_rtp = (
                f"vp8enc name=enc deadline=1 cpu-used=8 threads=4 error-resilient=partitions "
                f"lag-in-frames=0 end-usage=cbr target-bitrate={bps} keyframe-max-dist={fps} ! "
                f"rtpvp8pay pt=96 ! "
                f"application/x-rtp,media=video,encoding-name=VP8,payload=96 ! "
            )
        elif m == "webrtc-vp9":
            enc_rtp = (
                f"vp9enc name=enc deadline=1 cpu-used=8 threads=4 row-mt=1 "
                f"lag-in-frames=0 end-usage=cbr target-bitrate={bps} keyframe-max-dist={fps} ! "
                f"rtpvp9pay pt=96 ! "
                f"application/x-rtp,media=video,encoding-name=VP9,payload=96 ! "
            )
        elif m in ("webrtc-openh264", "webrtc-hybrid-openh264"):
            enc_rtp = (
                f"openh264enc name=enc usage-type=screen complexity=low multi-thread=4 "
                f"bitrate={bps} rate-control=bitrate ! "
                f"video/x-h264,profile=constrained-baseline ! "
                f"rtph264pay config-interval=-1 aggregate-mode=zero-latency pt=96 ! "
                f"application/x-rtp,media=video,encoding-name=H264,payload=96 ! "
            )
        else:
            enc_rtp = (
                f"x264enc name=enc tune=zerolatency speed-preset=ultrafast sliced-threads=true threads=4 "
                f"vbv-buf-capacity=80 bitrate={kbps} key-int-max={fps} bframes=0 aud=false ! "
                f"video/x-h264,profile=constrained-baseline ! "
                f"rtph264pay config-interval=-1 aggregate-mode=zero-latency pt=96 ! "
                f"application/x-rtp,media=video,encoding-name=H264,payload=96 ! "
            )

        webrtc = (
            "webrtcbin name=sendrecv bundle-policy=max-bundle latency=0 "
            "stun-server=stun://stun.l.google.com:19302"
        )
        desc = prefix + enc_rtp + webrtc
        if self.pulse_sink and m.startswith("webrtc-hybrid"):
            desc += (
                f" pulsesrc device={self.pulse_sink}.monitor do-timestamp=true buffer-time=20000 latency-time=10000 ! "
                f"audio/x-raw,rate=48000,channels=1 ! queue max-size-buffers=2 leaky=downstream ! "
                f"opusenc bitrate=64000 frame-size=10 ! rtpopuspay pt=97 ! "
                f"application/x-rtp,media=audio,encoding-name=OPUS,payload=97 ! sendrecv."
            )
        return desc

    def _reset_mse_state(self) -> None:
        self._mse_init_sent = False
        self._mse_init_buf.clear()
        self._mse_frag_buf.clear()
        self._mse_expected_frag_len = 0

    def _on_mse_sample(self, sink):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.OK
        buf = sample.get_buffer()
        ok, mapinfo = buf.map(Gst.MapFlags.READ)
        if not ok:
            return Gst.FlowReturn.OK
        try:
            data = bytes(mapinfo.data)
        finally:
            buf.unmap(mapinfo)

        if not self._mse_init_sent:
            if len(data) >= 8 and data[4:8] in (b"ftyp", b"moov"):
                self._mse_init_buf.extend(data)
                if data[4:8] == b"moov":
                    self._mse_init_sent = True
                    self._emit_binary_packet(bytes([PACKET_MSE_CHUNK, 0x01]) + bytes(self._mse_init_buf))
                    self._mse_init_buf.clear()
                return Gst.FlowReturn.OK
            elif len(self._mse_init_buf) > 0:
                self._mse_init_sent = True
                self._emit_binary_packet(bytes([PACKET_MSE_CHUNK, 0x01]) + bytes(self._mse_init_buf))
                self._mse_init_buf.clear()

        if len(data) >= 8 and data[4:8] == b"moof":
            if len(self._mse_frag_buf) > 0:
                self._emit_binary_packet(bytes([PACKET_MSE_CHUNK, 0x02]) + bytes(self._mse_frag_buf))
                self._mse_frag_buf.clear()
            moof_sz = struct.unpack(">I", data[:4])[0]
            self._mse_frag_buf.extend(data)
            self._mse_expected_frag_len = moof_sz
            return Gst.FlowReturn.OK

        if len(data) >= 8 and data[4:8] == b"mdat" and self._mse_expected_frag_len > 0:
            mdat_sz = struct.unpack(">I", data[:4])[0]
            self._mse_expected_frag_len += mdat_sz
            self._mse_frag_buf.extend(data)
        elif len(self._mse_frag_buf) > 0:
            self._mse_frag_buf.extend(data)

        if self._mse_expected_frag_len > 0 and len(self._mse_frag_buf) >= self._mse_expected_frag_len:
            self._emit_binary_packet(bytes([PACKET_MSE_CHUNK, 0x02]) + bytes(self._mse_frag_buf))
            self._mse_frag_buf.clear()
            self._mse_expected_frag_len = 0

        return Gst.FlowReturn.OK

    def _on_webcodecs_sample(self, sink):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.OK
        buf = sample.get_buffer()
        is_key = 0 if buf.has_flags(Gst.BufferFlags.DELTA_UNIT) else 1
        pts_ns = buf.pts if buf.pts != Gst.CLOCK_TIME_NONE else 0
        pts_us = int(pts_ns // 1000)
        ok, mapinfo = buf.map(Gst.MapFlags.READ)
        if not ok:
            return Gst.FlowReturn.OK
        try:
            data = bytes(mapinfo.data)
        finally:
            buf.unmap(mapinfo)

        hdr = struct.pack(">BBQ", PACKET_WEBCODECS_CHUNK, is_key, pts_us)
        self._emit_binary_packet(hdr + data)
        return Gst.FlowReturn.OK

    def _on_xsrc_probe(self, _pad, _info):
        if self.damage_gate and not self.damage_gate.should_pass():
            return Gst.PadProbeReturn.DROP
        return Gst.PadProbeReturn.OK

    def build_pipeline(self) -> None:
        self._reset_mse_state()
        if self.damage_gate:
            self.damage_gate.close()
            self.damage_gate = None
        desc = self._build_encoder_and_sink()
        self.pipe = Gst.parse_launch(desc)
        self.enc_elem = self.pipe.get_by_name("enc")

        if self.mode == "webrtc-hybrid-gate":
            xsrc = self.pipe.get_by_name("xsrc")
            if xsrc is not None:
                pad = xsrc.get_static_pad("src")
                if pad is not None:
                    self.damage_gate = _XDamageGate(self.display, idle_sec=0.35, keepalive_sec=0.50)
                    pad.add_probe(Gst.PadProbeType.BUFFER, self._on_xsrc_probe)

        if self.is_binary_mode:
            sink = self.pipe.get_by_name("sink")
            if self.mode == "mse-fmp4":
                sink.connect("new-sample", self._on_mse_sample)
            else:
                sink.connect("new-sample", self._on_webcodecs_sample)
            self.webrtc = None
        else:
            self.webrtc = self.pipe.get_by_name("sendrecv")
            self.webrtc.connect("on-negotiation-needed", self.on_negotiation_needed)
            self.webrtc.connect("on-ice-candidate", self.on_ice_candidate)
            if self.mode.startswith("webrtc-hybrid"):
                try:
                    self.pipe.set_state(Gst.State.READY)
                    dc = self.webrtc.emit("create-data-channel", "input", None)
                    if dc is not None:
                        self.dc = dc
                        dc.connect("on-message-string", self.on_dc_message_string)
                except Exception:
                    self.dc = None

        bus = self.pipe.get_by_bus() if hasattr(self.pipe, "get_by_bus") else self.pipe.get_bus()
        bus.add_signal_watch()
        bus.connect("message::error", self.on_bus_error)

    def on_dc_message_string(self, _dc, msg_str: str) -> None:
        try:
            payload = json.loads(msg_str)
            if isinstance(payload, dict):
                if self.damage_gate:
                    self.damage_gate.poke()
                emit_json({"type": "dc_input", "payload": payload})
        except Exception:
            pass

    def on_bus_error(self, _bus, msg):
        err, dbg = msg.parse_error()
        if not self.is_binary_mode:
            emit_json({"type": "webrtc_error", "error": f"{err.message} ({dbg})"})
        else:
            sys.stderr.write(f"[gst_stream {self.mode}] {err.message} ({dbg})\n")
            sys.stderr.flush()

    def on_negotiation_needed(self, element):
        promise = Gst.Promise.new_with_change_func(self.on_offer_created, element, None)
        element.emit("create-offer", None, promise)

    def on_offer_created(self, promise, element, _user_data):
        promise.wait()
        reply = promise.get_reply()
        offer = reply.get_value("offer")
        p2 = Gst.Promise.new()
        element.emit("set-local-description", offer, p2)
        p2.interrupt()
        sdp_text = offer.sdp.as_text()
        emit_json({"type": "webrtc_offer", "sdp": sdp_text})

    def on_ice_candidate(self, _element, mlineindex, candidate):
        emit_json({"type": "webrtc_ice", "candidate": {"candidate": candidate, "sdpMLineIndex": mlineindex}})

    def handle_answer(self, sdp_text: str):
        if not self.webrtc:
            return
        _res, sdpmsg = GstSdp.SDPMessage.new()
        GstSdp.sdp_message_parse_buffer(bytes(sdp_text.encode("utf-8")), sdpmsg)
        answer = GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.ANSWER, sdpmsg)
        p = Gst.Promise.new()
        self.webrtc.emit("set-remote-description", answer, p)
        p.interrupt()

    def handle_ice(self, cand: dict):
        if not self.webrtc or not cand:
            return
        c_str = cand.get("candidate")
        mline = int(cand.get("sdpMLineIndex", 0))
        if c_str:
            self.webrtc.emit("add-ice-candidate", mline, c_str)

    def restart(self, width: int, height: int):
        nw = max(240, int(width) & ~1)
        nh = max(180, int(height) & ~1)
        if nw == self.width and nh == self.height:
            return
        self.width = nw
        self.height = nh
        if self.pipe:
            self.pipe.set_state(Gst.State.NULL)
        if self.damage_gate:
            self.damage_gate.close()
            self.damage_gate = None
        self.build_pipeline()
        self.pipe.set_state(Gst.State.PLAYING)

    def stdin_reader(self):
        for raw in sys.stdin:
            line = raw.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
            except Exception:
                continue
            ctype = cmd.get("type")
            if ctype == "webrtc_answer" and cmd.get("sdp"):
                GLib.idle_add(self.handle_answer, cmd["sdp"])
            elif ctype == "webrtc_ice" and cmd.get("candidate"):
                GLib.idle_add(self.handle_ice, cmd["candidate"])
            elif ctype == "resize" and cmd.get("width") and cmd.get("height"):
                GLib.idle_add(self.restart, int(cmd["width"]), int(cmd["height"]))
            elif ctype == "stop":
                GLib.idle_add(self.loop.quit)
                break

    def run(self):
        Gst.init(None)
        self.build_pipeline()
        self.pipe.set_state(Gst.State.PLAYING)
        t = threading.Thread(target=self.stdin_reader, daemon=True)
        t.start()
        try:
            self.loop.run()
        finally:
            if self.pipe:
                self.pipe.set_state(Gst.State.NULL)
            if self.damage_gate:
                self.damage_gate.close()
                self.damage_gate = None


if __name__ == "__main__":
    disp = sys.argv[1] if len(sys.argv) > 1 else ":100"
    w = int(sys.argv[2]) if len(sys.argv) > 2 else 1280
    h = int(sys.argv[3]) if len(sys.argv) > 3 else 720
    fps = int(sys.argv[4]) if len(sys.argv) > 4 else 60
    kbps = int(sys.argv[5]) if len(sys.argv) > 5 else 3200
    ox = int(sys.argv[6]) if len(sys.argv) > 6 else 0
    oy = int(sys.argv[7]) if len(sys.argv) > 7 else 0
    mode = sys.argv[8] if len(sys.argv) > 8 else "webrtc-x264"
    psink = sys.argv[9] if len(sys.argv) > 9 else ""
    GstStreamRunner(disp, w, h, fps, kbps, ox, oy, mode, psink).run()
