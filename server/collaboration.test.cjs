const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const WebSocket = require("ws");
const Y = require("yjs");
const prisma = require("./dist/core/db").default;
const { setupWebSocket } = require("./dist/websocket/server");

test("concurrent edits converge, viewers cannot write, and reopening restores state", { timeout: 5000 }, async t => {
  let content = "";
  let saved;
  const persisted = new Promise(resolve => { saved = resolve });
  prisma.document.findUnique = async ({select}) => select.content ? {content} :
    {ownerId: "a", shares: [{role: currentRole}]};
  let currentRole = "EDITOR";
  prisma.user.findUnique = async ({where}) => ({id: where.id});
  prisma.document.update = async ({data}) => { content = data.content; saved(); };
  const server = http.createServer();
  setupWebSocket(server);
  const sockets = [];
  t.after(() => {
    sockets.forEach(s => s.terminate());
    server.close();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  function join(userId) {
    return new Promise((resolve, reject) => {
      const token = jwt.sign({userId}, process.env.JWT_SECRET || "supersecretkey");
      const socket = new WebSocket("ws://127.0.0.1:" + server.address().port + "?room=test&protocol=y1",
        {headers: {Cookie: "token=" + token}});
      sockets.push(socket);
      const doc = new Y.Doc();
      socket.on("error", reject);
      socket.on("message", (data, binary) => {
        if (binary) Y.applyUpdate(doc, data, socket);
        else if (JSON.parse(data).type === "init") {
          doc.on("update", (update, origin) => {
            if (origin !== socket) socket.send(update);
          });
          resolve(doc.getText("body"));
        }
      });
    });
  }
  const [a,b] = await Promise.all([join("a"),join("b")]);
  currentRole = "VIEWER";
  const viewer = await join("v");
  viewer.insert(0,"blocked");
  const synced = new Promise(resolve => viewer.observe(() => {
    if (viewer.length === 207) resolve();
  }));
  for (let i=0; i<100; i++) {
    a.insert(i,"A");
    b.insert(i,"B");
  }
  await synced;
  await Promise.all(sockets.map(s => new Promise(resolve => {
    s.once("close",resolve);
    s.close();
  })));
  assert.equal(a.toString(),b.toString());
  assert.equal(a.length,200);
  await persisted;
  assert.ok(content.startsWith("y1:"));
  assert.equal((await join("v")).toString(),a.toString());
});
