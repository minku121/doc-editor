"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import { createDocument } from "@tiptap/core";
import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import TextAlign from "@tiptap/extension-text-align";
import FontFamily from "@tiptap/extension-font-family";
import { TextStyle } from "@tiptap/extension-text-style";
import Image from "@tiptap/extension-image";
import Color from "@tiptap/extension-color";
import Highlight from "@tiptap/extension-highlight";
import { FileText } from "lucide-react";

import { ActiveUser, Document, User } from "@/types";
import { AuthView } from "@/components/auth/auth-view";
import { EditorView } from "@/components/editor/editor-view";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3200";
const WS_URL = API_URL.replace(/^http/, "ws");

export default function EditorPage() {
  const router = useRouter();
  const socketRef = useRef<WebSocket | null>(null);
  const [shared] = useState(() => new Y.Doc());
  const [user, setUser] = useState<User | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [document, setDocument] = useState<Document | null>(null);
  const [role, setRole] = useState("VIEWER");
  const [connected, setConnected] = useState(false);
  const [activeUsers, setActiveUsers] = useState<ActiveUser[]>([]);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: shared }),
      TextStyle,
      FontFamily,
      Color,
      Highlight.configure({ multicolor: true }),
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      Image.configure({ allowBase64: true, inline: true }),
    ],
    editable: false,
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        class: "w-full min-h-[550px] outline-none max-w-none focus:outline-none",
      },
    },
  });

  useEffect(() => {
    fetch(`${API_URL}/me`, { credentials: "include" })
      .then((res) => {
        if (!res.ok) throw new Error("Not authenticated");
        return res.json();
      })
      .then((data) => setUser(data.user ?? null))
      .catch(() => setUser(null))
      .finally(() => setIsAuthLoading(false));
  }, []);

  const connectToDocument = useCallback(
    (doc: Document) => {
      if (!editor) return;
      setDocument(doc);
      let retry: ReturnType<typeof setTimeout>;
      let delay = 500;
      let stopped = false;

      const connect = () => {
        const socket = new WebSocket(WS_URL + "?protocol=y1&room=" + encodeURIComponent(doc.id));
        socket.binaryType = "arraybuffer";
        socketRef.current = socket;
        const send = (update: Uint8Array, origin: unknown) => {
          if (origin !== socket && socket.readyState === WebSocket.OPEN) {
            socket.send(update.slice());
          }
        };
        socket.onmessage = (event) => {
          if (stopped) return;
          try {
            if (event.data instanceof ArrayBuffer) {
              Y.applyUpdate(shared, new Uint8Array(event.data), socket);
              return;
            }
            const data = JSON.parse(event.data);
            if (data.type === "init") {
              if (typeof data.legacy === "string") {
                let content = data.legacy || "<p></p>";
                try {
                  const parsed = JSON.parse(content);
                  content = parsed.type === "document_update" ? parsed.content : parsed;
                } catch {
                  // Older documents may contain HTML.
                }
                // Concurrent first readers must create identical Yjs item IDs.
                const seed = new Y.Doc();
                seed.clientID = 1;
                const root = createDocument(content, editor.schema, {}, { errorOnInvalidContent: true });
                prosemirrorToYXmlFragment(root, seed.getXmlFragment("default"));
                Y.applyUpdate(shared, Y.encodeStateAsUpdate(seed), socket);
                seed.destroy();
              }
              const writable = data.role === "OWNER" || data.role === "EDITOR";
              if (writable) {
                // Recover edits that were in flight when the connection dropped.
                send(Y.encodeStateAsUpdate(shared, Uint8Array.from(data.vector)), null);
                shared.on("update", send);
              }
              editor.setEditable(writable, false);
              setRole(data.role);
              setConnected(true);
              delay = 500;
            } else if (data.type === "active_users_update") {
              setActiveUsers(data.activeUsers);
            }
          } catch (error) {
            console.error("Failed to synchronize document", error);
            stopped = true;
            editor.setEditable(false, false);
            setConnected(false);
            socket.close();
          }
        };
        socket.onclose = ({ code }) => {
          shared.off("update", send);
          if (stopped) return;
          editor.setEditable(false, false);
          setConnected(false);
          setActiveUsers([]);
          if (code !== 1008 && code !== 1000) {
            retry = setTimeout(connect, delay);
            delay = Math.min(delay * 2, 10000);
          }
        };
      };
      connect();
      return () => {
        stopped = true;
        clearTimeout(retry);
        socketRef.current?.close();
      };
    },
    [editor, shared]
  );

  useEffect(() => {
    if (!user || !editor) return;
    let disconnect: (() => void) | undefined;

    let cancelled = false;
    const documentId = new URLSearchParams(window.location.search).get("id");
    if (!documentId) {
      router.replace("/");
      return () => {
        cancelled = true;
      };
    }

    fetch(`${API_URL}/documents`, { credentials: "include" })
      .then((res) => {
        if (!res.ok) throw new Error("Failed to fetch documents");
        return res.json() as Promise<Document[]>;
      })
      .then((documents) => {
        if (cancelled) return;
        const selectedDocument = documents.find((doc) => doc.id === documentId);
        if (!selectedDocument) {
          router.replace("/");
          return;
        }
        disconnect = connectToDocument(selectedDocument);
      })
      .catch((error) => {
        console.error(error);
        if (!cancelled) router.replace("/");
      });

    return () => {
      cancelled = true;
      disconnect?.();
    };
  }, [connectToDocument, editor, router, user]);

  const handleBack = () => {
    socketRef.current?.close(1000);
    router.push("/");
  };

  if (isAuthLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg-app)]">
        <div className="flex flex-col items-center gap-3">
          <FileText className="w-5 h-5 text-[var(--text-primary)] animate-pulse" />
          <span className="text-sm text-[var(--text-muted)]">Loading...</span>
        </div>
      </div>
    );
  }

  if (!user) return <AuthView onSuccess={setUser} apiUrl={API_URL} />;
  if (!document) return null;

  return (
    <EditorView
      editor={editor}
      document={document}
      currentUser={user}
      role={role}
      connected={connected}
      activeUsers={activeUsers}
      apiUrl={API_URL}
      onBack={handleBack}
    />
  );
}
