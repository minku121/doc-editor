import { WebSocketServer, WebSocket } from "ws";
import http from "http";
import jwt from "jsonwebtoken";
import prisma from "../core/db";
import { rooms, ClientObj } from "./store";
import * as Y from "yjs";

const JWT_SECRET = process.env.JWT_SECRET || "supersecretkey";
const prefix = "y1:";
class LiveDocument {
  readonly doc = new Y.Doc();
  legacy?: string;
  timer?: ReturnType<typeof setTimeout>;
  saving = false;
  dirty = false;

  constructor(readonly id: string, content: string) {
    if (content.startsWith(prefix)) {
      Y.applyUpdate(this.doc, Buffer.from(content.slice(prefix.length), "base64"));
    } else {
      this.legacy = content;
    }
    this.doc.on("update", (update: Uint8Array, sender: WebSocket) => {
      this.legacy = undefined;
      this.dirty = true;
      rooms.get(id)?.forEach(({ socket }) => {
        if (socket !== sender && socket.readyState === WebSocket.OPEN) socket.send(update);
      });
      this.schedule();
    });
  }

  schedule() {
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), 3000);
  }

  async flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.saving) return;
    if (this.dirty) {
      this.saving = true;
      this.dirty = false;
      try {
        const content = prefix + Buffer.from(Y.encodeStateAsUpdate(this.doc)).toString("base64");
        await prisma.document.update({ where: { id: this.id }, data: { content } });
      } catch (error) {
        console.error("Document save failed", this.id, error);
        this.dirty = true;
        this.schedule();
      } finally {
        this.saving = false;
      }
    }
    if (!rooms.has(this.id) && !this.timer) {
      if (this.dirty) return void this.flush();
      live.delete(this.id);
      this.doc.destroy();
    }
  }
}
const live = new Map<string, LiveDocument>();

export const setupWebSocket = (server: http.Server) => {
  const wss = new WebSocketServer({ server });

  wss.on("connection", async (socket, req) => {
    const url = new URL(req.url || "", `http://${req.headers.host}`);
    const roomId = url.searchParams.get("room");
    
    let token = "";
    const cookiesHeader = req.headers.cookie;
    if (cookiesHeader) {
      const cookies = cookiesHeader.split(';').reduce((res: Record<string, string>, item) => {
        const data = item.trim().split('=');
        if (data.length === 2) {
           res[data[0]] = data[1];
        }
        return res;
      }, {});
      token = cookies.token || "";
    }

    if (!roomId || !token || url.searchParams.get("protocol") !== "y1") {
      socket.close(1008, "Reload editor or sign in");
      return;
    }

    let userId: string;
    try {
      const payload = jwt.verify(token, JWT_SECRET) as { userId: string };
      userId = payload.userId;
    } catch {
      socket.close(1008, "Invalid token");
      return;
    }

    // Check permissions
    const doc = await prisma.document.findUnique({
      where: { id: roomId },
      select: { ownerId: true, shares: { where: { userId } } }
    });

    const joiningUser = await prisma.user.findUnique({ where: { id: userId } });

    if (!doc || !joiningUser) {
      socket.close(1008, "Document or User not found");
      return;
    }

    let role = "VIEWER";
    if (doc.ownerId === userId) {
      role = "OWNER";
    } else if (doc.shares.length > 0) {
      role = doc.shares[0].role;
    } else {
      socket.close(1008, "No permission");
      return;
    }

    if (socket.readyState !== WebSocket.OPEN) return;
    let state = live.get(roomId);
    if (!state) {
      const saved = await prisma.document.findUnique({ where: { id: roomId }, select: { content: true } });
      if (!saved || socket.readyState !== WebSocket.OPEN) return socket.close();
      state = live.get(roomId) ?? new LiveDocument(roomId, saved.content);
      live.set(roomId, state);
    }

    if (!rooms.has(roomId)) rooms.set(roomId, new Set());
    const clientObj: ClientObj = { socket, role, user: { id: joiningUser.id, name: joiningUser.name, email: joiningUser.email } };
    const room = rooms.get(roomId)!;
    room.add(clientObj);

    const broadcastActiveUsers = () => {
      const activeUsers = Array.from(room).map(c => ({ id: c.user.id, name: c.user.name, email: c.user.email, role: c.role }));
      const msg = JSON.stringify({ type: "active_users_update", activeUsers });
      room.forEach(c => {
        if (c.socket.readyState === WebSocket.OPEN) {
          c.socket.send(msg);
        }
      });
    };

    if (state.legacy === undefined) socket.send(Y.encodeStateAsUpdate(state.doc));
    socket.send(JSON.stringify({
      type: "init", role, legacy: state.legacy, vector: Array.from(Y.encodeStateVector(state.doc)),
    }));
    broadcastActiveUsers();

    socket.on("message", (data, binary) => {
      if (role !== "OWNER" && role !== "EDITOR") return;
      if (!binary || !Buffer.isBuffer(data)) return socket.close(1008, "Invalid update");
      try {
        Y.applyUpdate(state.doc, data, socket);
      } catch {
        socket.close(1008, "Invalid update");
      }
    });

    socket.on("close", () => {
      room.delete(clientObj);
      if (room.size === 0) {
        rooms.delete(roomId);
        void state.flush();
      } else {
        broadcastActiveUsers();
      }
    });
  });
};
