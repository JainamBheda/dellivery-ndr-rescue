/**
 * Rings when the chat page is closed. The push itself is empty, so this asks our own server whether a call is waiting.
 * Each chat registers its own copy under /c/<chat id>, which is how it knows which chat to open.
 */
const page = new URL(self.registration.scope).pathname;
const chat = page.split("/").pop();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("push", (e) => e.waitUntil((async () => {
  let ringing = false;
  try {
    ringing = (await (await fetch(`/api/chat/${chat}`)).json()).call === "ringing";
  } catch { /* Browsers insist on a notification for every push, so show the plain one. */ }
  await self.registration.showNotification(ringing ? "Dellivery is calling" : "You missed a call from Dellivery", {
    body: ringing ? "Tap to answer the call about your delivery." : "Tap to call back about your delivery.",
    icon: "/icon.svg", tag: "call", renotify: true, requireInteraction: ringing, vibrate: [400, 200, 400, 200, 400],
  });
})()));
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).find((c) => new URL(c.url).pathname === page);
    await (open ? open.focus() : self.clients.openWindow(page));
  })());
});
