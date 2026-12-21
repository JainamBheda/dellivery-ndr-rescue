import { api } from "/common.js";

const form = document.getElementById("start");
const error = document.getElementById("error");
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const button = form.querySelector("button");
  button.disabled = true;
  button.textContent = "Creating the delivery";
  error.hidden = true;
  try {
    const { id } = await api("/api/demo/start", { method: "POST", body: Object.fromEntries(new FormData(form)) });
    location.href = `/c/${id}`;
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
    button.disabled = false;
    button.textContent = "Start chat";
  }
});
// Coming back with the browser's back button restores the page as it was, button included.
addEventListener("pageshow", (e) => e.persisted && location.reload());
