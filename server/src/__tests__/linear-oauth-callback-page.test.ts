import { describe, expect, it, vi } from "vitest";
import { linearOAuthPopupPage } from "../routes/linear-auth.js";

describe("linearOAuthPopupPage", () => {
  it("encodes query values for both HTML and the inline script", () => {
    const value = `</script><i a="1" b='2'>&`;
    const page = linearOAuthPopupPage({ code: value, state: value, error: value });

    expect(page).not.toContain("<i ");
    expect(page.match(/<\/script>/g)).toHaveLength(1);
    expect(page).toContain("<h1>OAuth Error: &#60;/script&#62;&#60;i a=&#34;1&#34; b=&#39;2&#39;&#62;&#38;</h1>");

    const postMessage = vi.fn();
    const script = page.slice(page.indexOf("<script>") + 8, page.indexOf("</script>"));
    new Function("window", script)({ opener: { postMessage } });
    expect(postMessage).toHaveBeenCalledWith(
      { type: "linear-oauth-callback", code: value, state: value, error: value },
      "*",
    );
  });
});
