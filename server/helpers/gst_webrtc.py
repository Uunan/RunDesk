#!/usr/bin/env python3
"""GStreamer + WebRTC (ximagesrc -> x264enc zerolatency -> rtph264pay -> webrtcbin) streamer."""

import json
import sys
import threading

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC  # noqa: E402


def emit(obj: dict) -> None:
    try:
        sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


class GstWebRtcStreamer:
    def __init__(self, display: str, width: int, height: int, fps: int, bitrate_kbps: int, off_x: int, off_y: int):
        self.display = display
        self.width = max(240, int(width))
        self.height = max(180, int(height))
        self.fps = max(15, min(60, int(fps)))
        self.bitrate_kbps = max(800, min(8000, int(bitrate_kbps)))
        self.off_x = max(0, int(off_x))
        self.off_y = max(0, int(off_y))
        self.pipe = None
        self.webrtc = None
        self.loop = GLib.MainLoop()

    def build_pipeline(self) -> None:
        endx = self.off_x + self.width - 1
        endy = self.off_y + self.height - 1
        desc = (
            f"ximagesrc display-name={self.display} use-damage=0 show-pointer=false "
            f"startx={self.off_x} starty={self.off_y} endx={endx} endy={endy} ! "
            f"video/x-raw,framerate={self.fps}/1 ! "
            f"queue max-size-buffers=1 leaky=downstream ! "
            f"videoconvert ! video/x-raw,format=I420 ! "
            f"x264enc tune=zerolatency speed-preset=ultrafast sliced-threads=true threads=4 bitrate={self.bitrate_kbps} "
            f"key-int-max={self.fps * 2} bframes=0 ! "
            f"video/x-h264,profile=constrained-baseline ! "
            f"rtph264pay config-interval=1 pt=96 ! "
            f"queue max-size-buffers=2 leaky=downstream ! "
            f"application/x-rtp,media=video,encoding-name=H264,payload=96 ! "
            f"webrtcbin name=sendrecv bundle-policy=max-bundle stun-server=stun://stun.l.google.com:19302"
        )
        self.pipe = Gst.parse_launch(desc)
        self.webrtc = self.pipe.get_by_name("sendrecv")
        self.webrtc.connect("on-negotiation-needed", self.on_negotiation_needed)
        self.webrtc.connect("on-ice-candidate", self.on_ice_candidate)

        bus = self.pipe.get_bus()
        bus.add_signal_watch()
        bus.connect("message::error", self.on_bus_error)

    def on_bus_error(self, _bus, msg):
        err, dbg = msg.parse_error()
        emit({"type": "webrtc_error", "error": f"{err.message} ({dbg})"})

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
        emit({"type": "webrtc_offer", "sdp": sdp_text})

    def on_ice_candidate(self, _element, mlineindex, candidate):
        emit({"type": "webrtc_ice", "candidate": {"candidate": candidate, "sdpMLineIndex": mlineindex}})

    def handle_answer(self, sdp_text: str):
        if not self.webrtc:
            return
        res, sdpmsg = GstSdp.SDPMessage.new()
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
        self.width = max(240, int(width))
        self.height = max(180, int(height))
        if self.pipe:
            self.pipe.set_state(Gst.State.NULL)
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


if __name__ == "__main__":
    disp = sys.argv[1] if len(sys.argv) > 1 else ":100"
    w = int(sys.argv[2]) if len(sys.argv) > 2 else 1280
    h = int(sys.argv[3]) if len(sys.argv) > 3 else 720
    fps = int(sys.argv[4]) if len(sys.argv) > 4 else 60
    kbps = int(sys.argv[5]) if len(sys.argv) > 5 else 3000
    ox = int(sys.argv[6]) if len(sys.argv) > 6 else 0
    oy = int(sys.argv[7]) if len(sys.argv) > 7 else 0
    GstWebRtcStreamer(disp, w, h, fps, kbps, ox, oy).run()
