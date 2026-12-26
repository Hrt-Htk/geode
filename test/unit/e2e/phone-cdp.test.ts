import { assertEquals } from "@std/assert";
import { pickObsidianPage } from "../../../test/e2e/phone-cdp.ts";

Deno.test("pickObsidianPage skips the sidebar pages, devtools and workers", () => {
  const main = { type: "page", url: "http://localhost/", id: "main" };
  assertEquals(
    pickObsidianPage([
      { type: "page", url: "about:blank#sidebar-right:2d67", id: "right" },
      { type: "page", url: "devtools://devtools/bundled/inspector.html", id: "devtools" },
      { type: "worker", url: "", id: "worker" },
      main,
    ]),
    main,
  );
});

Deno.test("pickObsidianPage finds nothing while only a sidebar page is up", () => {
  assertEquals(
    pickObsidianPage([{ type: "page", url: "about:blank#sidebar-left:36a5", id: "left" }]),
    undefined,
  );
});
