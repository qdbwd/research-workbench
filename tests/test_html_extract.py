from unittest.mock import patch

import httpx

from knowledgeops_agent.sources.web import PublicWebReader, WebResearchService

URL = "https://docs.example.org/guide/start"


def test_article_header_and_multiple_code_nodes():
    result = extract(
        "<article><header><h1>Primary</h1>junk</header><pre><code>a</code>\n<code>b</code></pre></article>"
    )
    assert result.title == "Primary" and "junk" not in result.body
    assert "# Primary" in result.body and "a\nb" in result.body


def test_capture_keeps_code_and_image_when_truncated():
    from knowledgeops_agent.harness.browser.capture import _extract_markdown

    raw = {
        "url": URL,
        "text": "plain " * 100,
        "html": '<article><img data-original="/figure.png"><pre class="language-ts">'
        + "let example = 1;\n" * 12
        + "</pre></article>",
    }
    text = _extract_markdown(raw, 90)
    assert "https://docs.example.org/figure.png" in text
    assert "```ts" in text and text.endswith("```")


def extract(html):
    from knowledgeops_agent.sources.html_extract import extract_html_to_markdown

    return extract_html_to_markdown(html, url=URL)


def test_shiki_and_anchor():
    result = extract("""<main><article><h2><a href="#x">#</a>Quickstart<button>Copy</button></h2>
    <h2><a>#</a></h2><p>The<code>checkpointer</code>tracks <strong>Fix:</strong>Keep 中文<em>词</em>。</p>
    <div class="copy-wrapper language-python"><button>Copy</button><pre><code><span class="line"><span class="linenumber">1</span>from langgraph.checkpoint.memory import InMemorySaver</span><span class="line">    builder.compile(...)</span></code></pre></div></article></main>""")
    assert result.has_code_blocks and "## Quickstart" in result.body
    assert (
        "```python\nfrom langgraph.checkpoint.memory import InMemorySaver\n    builder.compile(...)\n```"
        in result.body
    )
    assert "The `checkpointer` tracks **Fix:** Keep 中文*词*。" in result.body
    assert "Copy" not in result.body and "##" not in result.body.splitlines()


def test_accept_markdown_once():
    original = "# Sample\n\n```ts\n  let value = 12;\n```\n\n" + "Example text " * 5 + "\n"
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(
            200, content=original, headers={"Content-Type": "text/markdown; charset=utf-8"}
        )

    reader = PublicWebReader(
        resolver=lambda *_: ["93.184.215.14"], transport=httpx.MockTransport(respond)
    )
    payload, _ = WebResearchService(None, reader=reader)._extract_snapshot_content(URL)
    assert len(requests) == 1 and requests[0].headers["accept"].startswith("text/markdown")
    assert payload["body"] == original and payload["body_format"] == "markdown"


def test_structure_and_urls():
    body = extract("""<main><div role="note">Note</div><blockquote>Quote</blockquote>
    <table><tr><td>Name</td><td>Value</td></tr><tr><td>A</td><td>B</td></tr></table>
    <ul><li>outer<ul><li>inner</li></ul></li></ul>
    <a href="/docs/api">Guide</a><img data-src="fig.png" alt="[Fig]
    1"></main>""").body
    for part in (
        "> Note",
        "> Quote",
        "| Name | Value |",
        "| --- | --- |",
        "- outer",
        "  - inner",
        "[Guide](https://docs.example.org/docs/api)",
        "![Fig 1](https://docs.example.org/guide/fig.png)",
    ):
        assert part in body.expandtabs()


def test_noise_and_unsafe_urls():
    body = extract("""<article>Keep<script>junk</script><iframe>junk</iframe><nav>junk</nav>
    <footer>junk</footer><button><svg>junk</svg></button><div style="display: none">junk</div>
    <img width="1" src="/junk"><img src="data:image/svg+xml,junk">
    <a href="javascript:alert(1)">text</a><img src="javascript:alert(1)"></article>""").body
    assert "Keep" in body
    assert all(part not in body for part in ("junk", "data:", "javascript:", "<", "!["))


def test_news_and_short_fallback():
    story = "The market is changing, and companies are responding. " * 6
    assert extract(f"<div><p>{story}</p></div>").parser.startswith("readability")
    with patch("trafilatura.extract", return_value="##\n" + story) as fallback:
        result = extract("<div>brief</div>")
        assert result.body == story.strip() and fallback.call_args.kwargs["include_images"]
        assert "```ts\nlet x\n```" in extract('<pre data-lang="ts"><code>let x</code></pre>').body


def test_charset_and_embedded_fence():
    result = extract('<meta charset="gbk"><title>中文</title><pre>```\n\n\nend</pre>'.encode("gbk"))
    assert result.title == "中文" and result.body == "````\n```\n\n\nend\n````"


def test_readability_and_trafilatura_fallback_without_main():
    story = "Detailed engineering explanation of event sourcing and checkpointing. " * 6
    comments = "Random reader comment arguing about unrelated topics. " * 6
    page = f"""<html><body>
      <div class="post">
        <h1>Deep Dive</h1>
        <p>{story}</p>
        <img src="/arch.png" alt="Architecture">
        <ul><li>Step one</li><li>Step two</li></ul>
        <blockquote>Key insight</blockquote>
      </div>
      <div class="comments">
        <h3>Reader Comments</h3>
        <p>{comments}</p>
      </div>
    </body></html>"""
    result = extract(page)
    assert result.parser == "readability-fidelity-markdown-v1"
    assert "Detailed engineering explanation" in result.body
    assert "Reader Comments" not in result.body and "Random reader comment" not in result.body

    code_page = f"""<html><body>
      <div class="post">
        <h1>Code Walkthrough</h1>
        <p>{story}</p>
        <pre class="language-python"><code>def run():\n    return 42</code></pre>
      </div>
      <div class="comments">
        <h3>Reader Comments</h3>
        <p>{comments}</p>
      </div>
    </body></html>"""
    code_result = extract(code_page)
    assert code_result.parser == "readability-fidelity-markdown-v1"
    assert code_result.has_code_blocks
    assert "```python\ndef run():\n    return 42\n```" in code_result.body
    assert "Reader Comments" not in code_result.body


def test_clean_preserves_body_paragraphs_copy_classes_and_callout_boundaries():
    html = """<html class="has-sidebar"><body class="cookie-banner-open">
      <main class="has-callout"><article class="callout-layout">
        <div class="body-copy">
          <p class="lead-copy">First paragraph text.</p>
          <p class="footer-note">Second paragraph note.</p>
        </div>
        <div class="article-copy">Short body copy.</div>
        <div class="copy-btn">Copy</div>
        <div class="btn-copy">Copy2</div>
        <div class="callout-tip">Tip text</div>
        <div class="mycallout">Plain div</div>
      </article></main>
    </body></html>"""
    result = extract(html)
    assert "First paragraph text." in result.body
    assert "Second paragraph note." in result.body
    assert "Short body copy." in result.body
    assert "> Tip text" in result.body
    assert "Plain div" in result.body and "> Plain div" not in result.body
    assert not result.body.startswith(">") and "> First paragraph" not in result.body
    assert "Copy" not in result.body and "Copy2" not in result.body


def test_table_cell_escapes_pipes_and_newlines():
    html = """<main><table>
      <thead><tr><th>Prop | Name</th><th>Type</th></tr></thead>
      <tbody>
        <tr><td><code>value</code></td><td><code>string | number</code></td></tr>
        <tr><td>Multi<br>line</td><td>A | B\nC</td></tr>
      </tbody>
    </table></main>"""
    body = extract(html).body
    assert r"| Prop \| Name | Type |" in body
    assert r"| `value` | `string \| number` |" in body
    assert r"| Multi line | A \| B C |" in body


def test_docusaurus_and_div_line_code_blocks_preserve_newlines():
    html = """<main>
      <pre class="prism-code language-python"><code><span class="token-line"><span class="token keyword">def</span> f():</span><span class="token-line">    return 1</span></code></pre>
      <pre class="language-ts"><code><div class="token-line">const a = 1;</div><div class="token-line">  const b = 2;</div></code></pre>
      <pre class="language-bash"><code><div class="code-line">echo a</div><div class="code-line">echo b</div></code></pre>
      <pre class="language-go"><code><div>func main() {</div><div>    println("hi")</div><div>}</div></code></pre>
      <pre class="language-sh"><div>set -e</div><div>echo ok</div></pre>
    </main>"""
    body = extract(html).body
    assert "```python\ndef f():\n    return 1\n```" in body
    assert "```ts\nconst a = 1;\n  const b = 2;\n```" in body
    assert "```bash\necho a\necho b\n```" in body
    assert '```go\nfunc main() {\n    println("hi")\n}\n```' in body
    assert "```sh\nset -e\necho ok\n```" in body


def test_close_fences_and_has_code_blocks_ignore_inline_triple_backticks():
    from knowledgeops_agent.sources.html_extract import close_fences

    inline = "```inline code``` followed by text\n\nSecond paragraph"
    assert close_fences(inline) == inline
    assert close_fences("````markdown\n```\ninside\n```\n").endswith("\n````")

    result = extract(
        "<article><p><code>```inline```</code> explanation text that is long enough to avoid fallback "
        + "extra words " * 12
        + "</p></article>"
    )
    assert result.has_code_blocks is False
    assert not result.body.rstrip().endswith("\n```")


def test_lazy_image_placeholder_falls_back_to_valid_src():
    html = """<article>
      <img data-src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
           src="https://cdn.example.org/real.png" alt="Real">
      <img data-src="   " data-original="/orig.png" alt="Orig">
    </article>"""
    body = extract(html).body
    assert "![Real](https://cdn.example.org/real.png)" in body
    assert "![Orig](https://docs.example.org/orig.png)" in body


def test_p2_html_extract_edge_cases():
    # <main> containing <article> + long <aside> selects <article>
    aside_noise = "Recommended sidebar links and promotional blurbs. " * 8
    nested = extract(
        f"<main><article><h1>Core Post</h1><p>Primary technical discussion about pipelines.</p></article>"
        f"<aside><p>{aside_noise}</p></aside></main>"
    )
    assert "Primary technical discussion" in nested.body
    assert "Recommended sidebar links" not in nested.body

    # Unsafe <a> in short article does not leave [click]
    unsafe = extract('<article><a href="javascript:alert(1)">click</a></article>')
    assert unsafe.body == "click"

    # Whitespace-only og:title falls back to <h1>
    blank_og = extract(
        '<html><head><meta property="og:title" content="   "></head>'
        "<body><article><h1>Real Heading</h1><p>Body text.</p></article></body></html>"
    )
    assert blank_og.title == "Real Heading"

    # Mintlify 2-level language wrapper
    mintlify = extract(
        '<article><div class="language-python"><div class="overflow-x-auto">'
        "<pre><code>print(1)</code></pre></div></div></article>"
    )
    assert "```python\nprint(1)\n```" in mintlify.body

    # Long line-numbers container (>120 chars) stripped inside <pre>
    nums = "\n".join(str(i) for i in range(1, 80))
    numbered = extract(
        f'<article><pre class="language-python"><span class="line-numbers">{nums}</span>'
        "<code>x = 1\ny = 2</code></pre></article>"
    )
    assert "```python\nx = 1\ny = 2\n```" in numbered.body
    assert "79" not in numbered.body


def test_capture_single_image_does_not_bypass_text_ratio_guard():
    from knowledgeops_agent.harness.browser.capture import _extract_markdown

    plain = "Important rendered application paragraph text.\n" * 15
    raw = {
        "url": URL,
        "text": plain,
        "html": '<article><img src="https://docs.example.org/hero.png" alt="Banner"></article>',
    }
    text = _extract_markdown(raw, 4000)
    assert "Important rendered application paragraph text." in text
    assert "![Banner]" not in text
