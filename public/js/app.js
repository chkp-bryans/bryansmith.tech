async function getJSON(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed request: ${url}`);
  return response.json();
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/'/g, "&#39;");
}

function formatDisplayDate(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || "Undated";
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC"
  });
}

function projectCard(repo) {
  const title = repo.name || "Project";
  const description = repo.description || "Open on GitHub for details.";
  return `
    <article class="repo-card">
      <h3><a href="${escapeAttr(repo.url)}" target="_blank" rel="noopener">${escapeHtml(title)}</a></h3>
      <p>${escapeHtml(description)}</p>
      <div class="card-meta">
        ${repo.highlight ? `<span class="badge">${escapeHtml(repo.highlight)}</span>` : ""}
        <span class="badge">GitHub</span>
      </div>
    </article>
  `;
}

function featuredCard(post) {
  if (!post) return "";
  const dateLabel = post.displayDate || formatDisplayDate(post.date);
  const readLabel = post.readMinutes ? `${post.readMinutes} min read` : "";
  const cover = post.cover
    ? `<div class="featured-cover"><img src="${escapeAttr(post.cover)}" alt="" loading="eager" decoding="async"></div>`
    : `<div class="featured-cover featured-cover-fallback" aria-hidden="true"></div>`;
  const tags = (post.tags || [])
    .slice(0, 3)
    .map((t) => `<span class="badge">${escapeHtml(t)}</span>`)
    .join("");
  return `
    <a class="featured-card" href="/writings/${encodeURIComponent(post.slug)}">
      ${cover}
      <div class="featured-body">
        <p class="featured-kicker">Featured</p>
        <h3>${escapeHtml(post.title)}</h3>
        <p>${escapeHtml(post.excerpt)}</p>
        <div class="featured-meta">
          <span class="badge latest-badge">Latest</span>
          <span class="badge">${escapeHtml(dateLabel)}</span>
          ${readLabel ? `<span class="badge">${escapeHtml(readLabel)}</span>` : ""}
          ${tags}
        </div>
      </div>
    </a>
  `;
}

function writingRow(post) {
  const dateLabel = post.displayDate || formatDisplayDate(post.date);
  const readLabel = post.readMinutes ? `${post.readMinutes} min` : "";
  const cover = post.cover
    ? `<div class="writing-row-cover"><img src="${escapeAttr(post.cover)}" alt="" loading="lazy" decoding="async"></div>`
    : `<div class="writing-row-cover"><div class="writing-row-cover-fallback" aria-hidden="true"></div></div>`;
  return `
    <a class="writing-row" href="/writings/${encodeURIComponent(post.slug)}" data-slug="${escapeAttr(post.slug)}">
      ${cover}
      <div>
        <h3>${escapeHtml(post.title)}</h3>
        <p>${escapeHtml(post.excerpt)}</p>
      </div>
      <div class="writing-row-meta">
        <span>${escapeHtml(dateLabel)}</span>
        ${readLabel ? `<span>${escapeHtml(readLabel)}</span>` : ""}
      </div>
    </a>
  `;
}

const writingsState = {
  posts: [],
  latestSlug: "",
  tag: "",
  sort: "newest"
};

function readWritingsParams() {
  const params = new URLSearchParams(window.location.search);
  const tag = (params.get("tag") || "").trim();
  const sort = (params.get("sort") || "newest").trim();
  writingsState.tag = tag;
  writingsState.sort = ["newest", "oldest", "title"].includes(sort) ? sort : "newest";
}

function writeWritingsParams() {
  const params = new URLSearchParams(window.location.search);
  if (writingsState.tag) params.set("tag", writingsState.tag);
  else params.delete("tag");
  if (writingsState.sort && writingsState.sort !== "newest") params.set("sort", writingsState.sort);
  else params.delete("sort");
  const query = params.toString();
  const hash = window.location.hash || "#writings";
  const next = `${window.location.pathname}${query ? `?${query}` : ""}${hash.startsWith("#writings") ? hash : "#writings"}`;
  window.history.replaceState({}, "", next);
}

function tagFrequency(posts) {
  const counts = new Map();
  posts.forEach((post) => {
    (post.tags || []).forEach((tag) => {
      counts.set(tag, (counts.get(tag) || 0) + 1);
    });
  });
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag, count }));
}

function sortedFilteredPosts() {
  let list = writingsState.posts.slice();
  if (writingsState.tag) {
    list = list.filter((post) => (post.tags || []).includes(writingsState.tag));
  }
  if (writingsState.sort === "oldest") {
    list.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  } else if (writingsState.sort === "title") {
    list.sort((a, b) => String(a.title).localeCompare(String(b.title)));
  } else {
    list.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  }
  return list;
}

function renderTagFilters() {
  const host = document.getElementById("writings-tag-filters");
  if (!host) return;
  const tags = tagFrequency(writingsState.posts).filter((item) => item.count > 1 || item.tag === writingsState.tag);
  const narrow = window.matchMedia("(max-width: 700px)").matches;
  const limit = narrow ? 4 : 8;
  let visible = tags.slice(0, limit);
  if (writingsState.tag && !visible.some((item) => item.tag === writingsState.tag)) {
    const active = tags.find((item) => item.tag === writingsState.tag);
    if (active) visible = [active, ...visible].slice(0, limit);
  }
  const chips = [
    { tag: "", label: "All" },
    ...visible.map((item) => ({ tag: item.tag, label: item.tag }))
  ];
  host.innerHTML = chips.map(({ tag, label }) => {
    const active = writingsState.tag === tag || (!writingsState.tag && tag === "");
    return `<button type="button" class="tag-filter${active ? " is-active" : ""}" data-tag="${escapeAttr(tag)}" aria-pressed="${active}">${escapeHtml(label)}</button>`;
  }).join("");
}

function renderWritings() {
  const featuredHost = document.getElementById("featured-writing");
  const target = document.getElementById("blog-grid");
  const status = document.getElementById("writings-status");
  const sortSelect = document.getElementById("writings-sort");
  if (!target) return;

  if (sortSelect) sortSelect.value = writingsState.sort;
  renderTagFilters();

  const posts = sortedFilteredPosts();
  if (!posts.length) {
    if (featuredHost) featuredHost.innerHTML = "";
    target.innerHTML = `<article class="repo-card"><p>No writings match this tag. Clear the filter to see everything.</p></article>`;
    if (status) status.textContent = writingsState.tag ? `0 writings tagged “${writingsState.tag}”` : "";
    return;
  }

  const [featured, ...rest] = posts;
  const showFeatured = !writingsState.tag && writingsState.sort === "newest";
  if (featuredHost) {
    featuredHost.innerHTML = showFeatured ? featuredCard(featured) : "";
  }

  const listPosts = showFeatured ? rest : posts;
  target.classList.remove("loading");
  target.innerHTML = listPosts.map((post) => writingRow(post)).join("");

  if (status) {
    status.textContent = writingsState.tag
      ? `${posts.length} writing${posts.length === 1 ? "" : "s"} tagged “${writingsState.tag}”`
      : `${posts.length} writing${posts.length === 1 ? "" : "s"}`;
  }
}

function setWritingsTag(tag) {
  writingsState.tag = writingsState.tag === tag ? "" : tag;
  writeWritingsParams();
  renderWritings();
}

function initWritingsControls() {
  const sortSelect = document.getElementById("writings-sort");
  const filters = document.getElementById("writings-tag-filters");
  if (sortSelect) {
    sortSelect.addEventListener("change", () => {
      writingsState.sort = sortSelect.value;
      writeWritingsParams();
      renderWritings();
    });
  }
  if (filters) {
    filters.addEventListener("click", (event) => {
      const btn = event.target.closest(".tag-filter");
      if (!btn) return;
      setWritingsTag(btn.getAttribute("data-tag") || "");
    });
  }
  window.addEventListener("resize", () => {
    if (writingsState.posts.length) renderTagFilters();
  });
}

function renderLoading(target, count) {
  if (!target) return;
  target.classList.add("loading");
  target.innerHTML = Array.from({ length: count }, () => `
    <article class="repo-card">
      <h3>Loading...</h3>
      <p>Fetching content...</p>
    </article>
  `).join("");
}

async function loadProjects() {
  const target = document.getElementById("projects-grid");
  if (!target) return;
  renderLoading(target, 2);
  try {
    const data = await getJSON("/api/showcase");
    target.classList.remove("loading");
    target.innerHTML = data.repos.map(projectCard).join("");
  } catch (_err) {
    target.classList.remove("loading");
    target.innerHTML = `<article class="repo-card"><p>Unable to load open source snapshots right now.</p></article>`;
  }
}

async function loadBlog() {
  const target = document.getElementById("blog-grid");
  if (!target) return;
  const featuredHost = document.getElementById("featured-writing");
  if (featuredHost) {
    featuredHost.innerHTML = `<div class="featured-card" aria-hidden="true"><div class="featured-cover featured-cover-fallback"></div><div class="featured-body"><p class="featured-kicker">Featured</p><h3>Loading...</h3><p>Fetching writings...</p></div></div>`;
  }
  renderLoading(target, 3);
  readWritingsParams();
  initWritingsControls();
  try {
    const data = await getJSON("/api/blog");
    writingsState.posts = data.posts || [];
    writingsState.latestSlug = writingsState.posts[0] ? writingsState.posts[0].slug : "";
    renderWritings();
  } catch (_err) {
    if (featuredHost) featuredHost.innerHTML = "";
    target.classList.remove("loading");
    target.innerHTML = `<article class="repo-card"><p>Unable to load writings right now.</p></article>`;
  }
}

function initMobileNav() {
  const toggle = document.querySelector(".menu-toggle");
  const nav = document.getElementById("primary-nav");
  if (!toggle || !nav) return;
  toggle.addEventListener("click", () => {
    const expanded = toggle.getAttribute("aria-expanded") === "true";
    toggle.setAttribute("aria-expanded", String(!expanded));
    nav.classList.toggle("open");
  });
  nav.querySelectorAll("a").forEach((link) => {
    link.addEventListener("click", () => {
      toggle.setAttribute("aria-expanded", "false");
      nav.classList.remove("open");
    });
  });
}

function initThemeToggle() {
  const button = document.getElementById("theme-toggle");
  if (!button) return;

  const syncLabel = () => {
    const theme = document.documentElement.getAttribute("data-theme") || "light";
    button.setAttribute("aria-label", theme === "dark" ? "Switch to light theme" : "Switch to dark theme");
    const label = button.querySelector(".theme-toggle-label");
    if (label) label.textContent = theme === "dark" ? "Light" : "Dark";
  };

  syncLabel();
  button.addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    const next = current === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("bs-theme", next);
    } catch (_err) {
      /* ignore quota / private mode */
    }
    syncLabel();
  });
}

function initInteractions() {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const revealItems = document.querySelectorAll(".hero-copy-block, .hero-topology, .section, .footer");
  if (reduce) {
    revealItems.forEach((item) => item.classList.add("is-visible"));
    return;
  }
  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add("is-visible");
        observer.unobserve(entry.target);
      }
    });
  }, { threshold: 0.1 });
  revealItems.forEach((item) => observer.observe(item));
}

const yearEl = document.getElementById("year");
if (yearEl) yearEl.textContent = new Date().getFullYear();
initThemeToggle();
initMobileNav();
initInteractions();
loadProjects();
loadBlog();
