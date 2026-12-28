# @doublecrawl/n8n-nodes-doublecrawl

This is an n8n community node. It lets you use [DoubleCrawl](https://doublecrawl.com) in your n8n workflows.

DoubleCrawl fetches web pages for you: it picks the route, exit address and browser identity, retries for up to 85 seconds, and returns the site's own status, headers and body together with an outcome (`delivered`, `refused`, `unreached`, `absent`, `request_error`).

The node also works as a tool for the n8n **AI Agent**.

[n8n](https://n8n.io/) is a [fair-code licensed](https://docs.n8n.io/n8n-community-license/) workflow automation platform.

[Installation](#installation) · [Operations](#operations) · [Credentials](#credentials) · [Usage](#usage) · [Compatibility](#compatibility) · [Resources](#resources)

## Installation

Follow the [installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) in the n8n community nodes documentation and install `@doublecrawl/n8n-nodes-doublecrawl`.

## Operations

The node fetches a URL through the DoubleCrawl router.

| Parameter | Description |
|---|---|
| URL | Absolute `http`/`https` URL to fetch. Required. |
| Method | `GET` or `POST`. |
| Options → Body | Request body for `POST`, as text. Set its `Content-Type` in Headers. |
| Options → Format | `Raw` (default): the body as the site sent it. `Markdown`: an HTML page as Markdown, best for AI. Both cost the same. |
| Options → Content | With Format `Markdown`: `Full Page` (default) or `Main Content`, without menus, header, footer and asides. |
| Options → Headers | Request headers for the site, e.g. `Accept: application/json` for APIs, or `Cookie`. |
| Options → Session ID | Keeps one exit address and browser identity across requests that belong together (cart, login, pagination). |
| Options → Max Body Length | Cuts the returned body to this many characters. Default `50000`; `0` means no limit. |
| Options → Include Response Headers | Adds the site's response headers to the output. |
| Options → Parallel Requests | How many items are fetched at once, 1 to 50. Default `2`, the Free plan's limit; set it up to your plan's requests at once (Start 5, Growth 25, Business 50, Scale 100). Output order and item pairing always match the input. The first item's value sets it. |
| Options → Retry | Retries once, after about 1 s (or the router's `X-DD-Retry-After-Ms`, up to 5 s), only when safe: the API could not be reached, or, for `GET`, the connection dropped or DoubleCrawl failed internally (`500`, or a 5xx from a proxy). The retry is a new request ID, `<id>.r1`, and shares the Timeout with the first attempt. `target_unreached` and `refused` are returned, not retried, except a `502 target_unreached` with `X-DD-Retry-After-Ms: 0`, which is re-sent once immediately. A rotated session is never re-sent. A `429 concurrency_limit_reached` (too many requests at once) is re-sent once after its `Retry-After`, up to 5 s, for any method: DoubleCrawl refused it before trying the site. Default on. |
| Options → Request ID | Your own ID, sent as `X-DD-Request-Id` and searchable in Request logs: 1 to 128 letters, digits, `.`, `_` or `-`. Generated when empty. When several items share the same ID, `.<item index>` is appended. |
| Options → Follow Redirects | Default on. Turn it off to get a site's 3xx back as data (`redirect: "manual"`). |
| Options → Timeout | Seconds to wait per request, retry included, 90 to 300. Default `95`. |

Each input item produces one output item:

```json
{
  "status": 200,
  "outcome": "delivered",
  "requestId": "dde1b5b36b3074a1",
  "body": "<!doctype html>..."
}
```

- `status` is the **site's** HTTP status. A 403 or 404 from the site is returned as data, not as an error. Branch on `outcome`, not on `status`.
- `truncated: true` is added when the body was cut to Max Body Length.
- `format` is added when you asked for Markdown: `markdown`, or `raw` when the page could not be converted (JSON, a PDF, an image), with the cause in `formatReason`. Asking for Markdown never fails a request.
- `headers` is added when Include Response Headers is on.
- `finalUrl` and `redirects` (from `X-DD-Final-Url` and `X-DD-Redirects`) are added when DoubleCrawl sends them.
- When no route reached the site (router `502 target_unreached` or `invalid_target_answer`), the item is `{ "status": 502, "outcome": "unreached", "code": "...", "requestId": "...", "body": "" }`.
- Errors from DoubleCrawl itself (for example `401 unauthorized`, `402 credits_exhausted`, `402 key_limit_reached`, `429 concurrency_limit_reached`, `403 target_blocked` for a domain on the DoubleCrawl restricted list (government sites; not retried, and not billed unless the URL redirected there: then the fetch is billed and its content withheld)) stop the node with a clear message. They become `{ "error": "...", "hint": "..." }` items when **On Error → Continue** is set, and always when the node runs as an AI Agent tool, so the model can read them.

The node waits up to 95 seconds per request by default, as DoubleCrawl recommends (Options → Timeout).

## Credentials

1. Sign up at [doublecrawl.com](https://doublecrawl.com) and create an API key at [app.doublecrawl.com/keys](https://app.doublecrawl.com/keys). Keys start with `ddr_`.
2. In n8n, create a **DoubleCrawl API** credential and paste the key.
3. Click **Test**: n8n calls `GET https://api.doublecrawl.com/nodes`, which needs a valid key and costs no credits.

The key is sent as `Authorization: Bearer ddr_…`.

## Usage

### Example: fetch a page

1. Add a **Manual Trigger**.
2. Add **DoubleCrawl**, select your credential and set URL to `https://example.com/`.
3. Execute the workflow. Add an **If** node on `{{ $json.outcome }}` equals `delivered` to handle refusals.

### Example: call a JSON API

Set URL to the API endpoint, add header `Accept: application/json`, and parse the result with `{{ JSON.parse($json.body) }}`.

### Example: AI Agent tool

1. Add an **AI Agent** with a chat model.
2. Under **Tools**, add **DoubleCrawl Tool**.
3. Click the ✨ button next to URL ("Let the model define this parameter"). The agent now fetches any URL it needs:
   > "What is the title of https://example.com/?"

Set **Format** to `Markdown` and **Content** to `Main Content` so the model reads the text, not the HTML. Keep **Max Body Length** at its default (or lower it) so pages fit into the model's context.

## Compatibility

Tested with n8n 3.5.4 (Docker image `n8nio/n8n:latest`), including use as an AI Agent tool.

## Resources

- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)
- [DoubleCrawl API documentation](https://doublecrawl.com/docs/)

## License

[MIT](LICENSE)
