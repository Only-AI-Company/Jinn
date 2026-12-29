(() => {
  const toggle = document.querySelector("#lang-toggle");
  const translations = document.querySelectorAll("[data-en][data-zh]");
  const imageTranslations = document.querySelectorAll("[data-alt-en][data-alt-zh]");
  const description = document.querySelector('meta[name="description"]');
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  const themeButtons = document.querySelectorAll("[data-theme-pick]");

  const beats = Array.from(document.querySelectorAll(".story-beat"));
  const cards = Array.from(document.querySelectorAll(".deck-card"));
  const deckAura = document.querySelector("#deck-aura");
  const deckActiveLabel = document.querySelector("#deck-active-label");
  const stageThemePill = document.querySelector("#stage-theme-pill");
  const stageZoomBtn = document.querySelector("#stage-zoom-btn");

  const lightbox = document.querySelector("#lightbox");
  const lightboxImg = document.querySelector("#lightbox-img");
  const lightboxTitle = document.querySelector("#lightbox-title");
  const lightboxCaption = document.querySelector("#lightbox-caption");
  const lightboxPrev = document.querySelector("#lightbox-prev");
  const lightboxNext = document.querySelector("#lightbox-next");
  const lightboxTheme = document.querySelector("#lightbox-theme");

  const AURAS_LIGHT = {
    blue: "rgba(37, 99, 235, 0.14)",
    indigo: "rgba(79, 70, 229, 0.14)",
    violet: "rgba(124, 58, 237, 0.14)",
    emerald: "rgba(5, 150, 105, 0.13)",
    cyan: "rgba(8, 145, 178, 0.13)",
    amber: "rgba(217, 119, 6, 0.13)",
    teal: "rgba(13, 148, 136, 0.13)",
    slate: "rgba(71, 85, 105, 0.13)",
  };
  const AURAS_DARK = {
    blue: "rgba(79, 131, 255, 0.22)",
    indigo: "rgba(129, 140, 248, 0.22)",
    violet: "rgba(167, 139, 250, 0.22)",
    emerald: "rgba(52, 211, 153, 0.18)",
    cyan: "rgba(34, 211, 238, 0.18)",
    amber: "rgba(251, 191, 36, 0.18)",
    teal: "rgba(45, 212, 191, 0.18)",
    slate: "rgba(148, 163, 184, 0.18)",
  };

  const VIEWS = [
    {
      key: "conversation",
      accent: "blue",
      dark: "./assets/screenshots/conversation.png?v=themes2",
      light: "./assets/screenshots/light/conversation.png?v=themes2",
      titleEn: "Main Agent & Approvals",
      titleZh: "主对话与审批",
      captionEn: "Reads local files, links live goals & tasks, and pauses outbound email until you click Approve.",
      captionZh: "读取本地文档、挂接真实目标与任务，把对外邮件停在决策卡等你批准。",
      altEn: "Jinn grouping trial feedback into a release checklist with priorities and acceptance criteria",
      altZh: "Jinn 将试用反馈整理为发布清单，列出优先级和验收标准",
    },
    {
      key: "tasks",
      accent: "indigo",
      dark: "./assets/screenshots/tasks.png?v=themes2",
      light: "./assets/screenshots/light/tasks.png?v=themes2",
      titleEn: "Task Board",
      titleZh: "任务看板",
      captionEn: "Four-column Kanban for Pending, Active, Review, and Done with clear partner handoffs.",
      captionZh: "待规划、进行中、验收中、已完成四列看板，伙伴干完直接推到验收列等你核对。",
      altEn: "Jinn Task Workbench Kanban board showing four lifecycle columns, goal filters, priority bars, and review handoffs",
      altZh: "Jinn 任务与产物四列看板：展示待规划、进行中、验收中、已完成四列及目标范围筛选",
    },
    {
      key: "room",
      accent: "violet",
      dark: "./assets/screenshots/room.png?v=themes2",
      light: "./assets/screenshots/light/room.png?v=themes2",
      titleEn: "Meeting Room",
      titleZh: "多伙伴群聊",
      captionEn: "Side-by-side independent analysis from specialist partners, with one-click Goal or Task writeback.",
      captionZh: "多位专家独立思考、并排输出观点，聊完一键写回目标或转为任务。",
      altEn: "Jinn Multi-Agent Meeting Room showing parallel side-by-side viewpoints from Market Researcher and Engineering Architect partners",
      altZh: "Jinn 多伙伴临时群聊界面：研究员与架构师并排给出市场转化与工程成本视角，支持写入目标或转为任务",
    },
    {
      key: "goals",
      accent: "emerald",
      dark: "./assets/screenshots/goals.png?v=themes2",
      light: "./assets/screenshots/light/goals.png?v=themes2",
      titleEn: "Goals & Rhythms",
      titleZh: "目标与节律",
      captionEn: "Measurable goals with live pacing, boundaries, and recurring scheduled rhythms.",
      captionZh: "量化目标配上每日/每周定时节律，到点自动唤醒继续推进。",
      altEn: "Jinn Goals and Rhythms view showing MRR progress pacing, boundaries, linked rhythms, and artifacts",
      altZh: "Jinn 目标与定时任务界面：展示 MRR 进度条、节奏状态、边界约束与关联产物",
    },
    {
      key: "partners",
      accent: "cyan",
      dark: "./assets/screenshots/partners.png?v=themes2",
      light: "./assets/screenshots/light/partners.png?v=themes2",
      titleEn: "Specialist Partners",
      titleZh: "专家伙伴",
      captionEn: "Coordinate Pi, Claude Code, Codex CLI, and ACP agents with enforced read-only sandboxes.",
      captionZh: "统一调度 Pi、Claude Code、Codex 与 ACP 伙伴，调研审查类强制只读隔离。",
      altEn: "Jinn Partners roster showing Jinn main agent alongside Architect, Researcher, Security Sentinel, and Growth Editor with read-only sandbox badges",
      altZh: "Jinn 伙伴名册界面：主 Agent 与架构师、研究员、审查官、增长编辑及只读隔离标签",
    },
    {
      key: "memory",
      accent: "amber",
      dark: "./assets/screenshots/memory.png?v=themes2",
      light: "./assets/screenshots/light/memory.png?v=themes2",
      titleEn: "Memory & Knowledge",
      titleZh: "长期记忆",
      captionEn: "Readable local rules with version rollback, topic notes, and local knowledge indexing.",
      captionZh: "本地可读可回滚的长期规则、专题笔记与本机文档库检索。",
      altEn: "Local memory showing saved work preferences and review rules",
      altZh: "长期记忆页面展示已保存的工作偏好和复查规则",
    },
    {
      key: "assets",
      accent: "teal",
      dark: "./assets/screenshots/assets.png?v=themes2",
      light: "./assets/screenshots/light/assets.png?v=themes2",
      titleEn: "Personal Assets",
      titleZh: "个人资产",
      captionEn: "Structured local Eidos inventory for domains, repos, servers, services, and channels.",
      captionZh: "本地 Eidos 资产清单，统一管理域名、代码仓、服务器、服务和渠道。",
      altEn: "Jinn project inventory with the desktop client selected and its details on the right",
      altZh: "项目资产列表与桌面客户端详情",
    },
    {
      key: "inbox",
      accent: "slate",
      dark: "./assets/screenshots/inbox.png?v=themes2",
      light: "./assets/screenshots/light/inbox.png?v=themes2",
      titleEn: "Unified Inbox",
      titleZh: "统一收件箱",
      captionEn: "Gmail, GitHub PRs, Slack, and quick notes gathered locally for one-click Jinn handoff.",
      captionZh: "Gmail、GitHub PR、Slack 与随手笔记统一收口，一键交给 Jinn 处理。",
      altEn: "Jinn inbox with four notes on release planning, design and user feedback",
      altZh: "Jinn 收件箱中的版本计划、设计走查和试用反馈",
    },
  ];

  const copy = {
    en: {
      title: "Jinn — Your Personal Desktop Agent",
      description:
        "Jinn is a local-first personal desktop agent. Turn conversations into Kanban tasks, coordinate Pi, Claude Code, and Codex partners, track long-term goals, and approve outbound actions before anything leaves your device.",
    },
    zh: {
      title: "Jinn — 你的个人桌面 Agent",
      description:
        "本地优先的个人桌面 Agent：从对话拆到任务看板、调度多款 AI 伙伴并行干活、按节奏推进长期目标，数据留在本地，外发前等你确认。",
    },
  };

  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let currentLang = "en";
  let currentTheme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  let activeIndex = 0;
  let lightboxIndex = 0;

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

  function updateStageMeta(index) {
    const view = VIEWS[index] || VIEWS[0];
    if (deckActiveLabel) {
      deckActiveLabel.dataset.en = view.titleEn;
      deckActiveLabel.dataset.zh = view.titleZh;
      deckActiveLabel.textContent = currentLang === "zh" ? view.titleZh : view.titleEn;
    }
    if (deckAura) {
      const palette = currentTheme === "dark" ? AURAS_DARK : AURAS_LIGHT;
      deckAura.style.setProperty("--aura-color", palette[view.accent] || palette.blue);
    }
  }

  /**
   * Physical 3D Stacked Window Deck (ZERO blur, ZERO clip-path slicing!).
   * - Active card sits razor-sharp front-and-center at scale(1), translateY(0).
   * - As you scroll toward the next beat, the incoming macOS window physically glides UP
   *   and sweeps in cleanly from below with 3D perspective, while previous windows tuck
   *   neatly upward into the depth stack behind it so their title bars peek cleanly!
   */
  let rafPending = false;
  function renderDeck() {
    rafPending = false;
    if (beats.length === 0 || cards.length === 0) return;

    const vh = window.innerHeight || 900;
    const isMobile = window.innerWidth <= 980;
    const anchorY = isMobile ? vh * 0.72 : vh * 0.5;

    const centers = beats.map((el) => {
      const r = el.getBoundingClientRect();
      return r.top + r.height * 0.5;
    });

    // Continuous floating scroll position `pos` across [0, beats.length - 1]
    let pos = 0;
    if (anchorY <= centers[0]) {
      pos = 0;
    } else if (anchorY >= centers[centers.length - 1]) {
      pos = beats.length - 1;
    } else {
      for (let i = 0; i < centers.length - 1; i += 1) {
        if (anchorY >= centers[i] && anchorY <= centers[i + 1]) {
          const span = Math.max(1, centers[i + 1] - centers[i]);
          const raw = (anchorY - centers[i]) / span;
          // Hold each screen dead-still in the middle, then physically glide the next card in smoothly
          const glide = clamp01((raw - 0.28) / 0.58);
          pos = i + glide;
          break;
        }
      }
    }

    const dominant = Math.round(pos);
    if (dominant !== activeIndex) {
      activeIndex = dominant;
      updateStageMeta(activeIndex);
    }

    for (let i = 0; i < beats.length; i += 1) {
      beats[i].classList.toggle("is-active", i === dominant);
    }

    // Position every macOS window card in strict front-to-back 3D stack order (100% solid, zero bleed!)
    const peekStepY = isMobile ? 12 : 18;
    const enterTravelPct = isMobile ? 64 : 88;

    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      const delta = i - pos; // 0 = front active, <0 = tucked behind in stack, >0 = rising from below

      if (reducedMotion) {
        const show = i === dominant;
        card.style.opacity = show ? "1" : "0";
        card.style.setProperty("--dim", "0");
        card.style.transform = "none";
        card.style.zIndex = show ? "20" : "1";
        card.style.pointerEvents = show ? "auto" : "none";
        continue;
      }

      if (delta <= 0) {
        // Active card (delta == 0) or previous cards tucked cleanly behind at top of stack
        const depth = -delta; // 0, 1, 2...
        if (depth > 2.2) {
          card.style.opacity = "0";
          card.style.setProperty("--dim", "0.5");
          card.style.pointerEvents = "none";
          card.style.zIndex = "1";
          card.style.transform = `translate3d(0, ${(-peekStepY * 2.2).toFixed(1)}px, 0) scale(0.88)`;
        } else {
          const scale = Math.max(0.88, 1 - depth * 0.055);
          const ty = -depth * peekStepY;
          const dim = Math.min(0.45, depth * 0.22);
          const fadeOut = depth > 1.7 ? Math.max(0, 1 - (depth - 1.7) / 0.5) : 1;
          card.style.opacity = fadeOut.toFixed(3);
          card.style.setProperty("--dim", dim.toFixed(3));
          card.style.zIndex = String(10 + i);
          card.style.pointerEvents = depth < 0.45 ? "auto" : "none";
          card.style.transform = `translate3d(0, ${ty.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
        }
      } else if (delta < 1) {
        // Incoming next window card glides smoothly UP & tilts flat — 100% opaque solid card!
        const t = easeOutCubic(1 - delta); // 0 entering from bottom -> 1 landed front-and-center
        const tyPct = (1 - t) * enterTravelPct;
        const scale = 0.94 + t * 0.06;
        const rx = (1 - t) * -7;
        const swayX = (1 - t) * (i % 2 === 1 ? 16 : -16);
        const fadeIn = Math.min(1, t * 5);
        card.style.opacity = fadeIn.toFixed(3);
        card.style.setProperty("--dim", "0");
        card.style.zIndex = String(10 + i);
        card.style.pointerEvents = t > 0.55 ? "auto" : "none";
        card.style.transform = `translate3d(${swayX.toFixed(1)}px, ${tyPct.toFixed(2)}%, 0) scale(${scale.toFixed(4)}) rotateX(${rx.toFixed(2)}deg)`;
      } else {
        // Waiting below off-stage
        card.style.opacity = "0";
        card.style.setProperty("--dim", "0");
        card.style.pointerEvents = "none";
        card.style.zIndex = String(10 + i);
        card.style.transform = `translate3d(0, ${enterTravelPct}%, 0) scale(0.94)`;
      }
    }
  }

  function requestDeckRender() {
    if (!rafPending) {
      rafPending = true;
      window.requestAnimationFrame(renderDeck);
    }
  }

  function syncThemedImages(theme) {
    const shots = document.querySelectorAll("img.themed-shot[data-dark-src][data-light-src]");
    for (const img of shots) {
      const target = theme === "dark" ? img.dataset.darkSrc : img.dataset.lightSrc;
      if (target && img.getAttribute("src") !== target) {
        img.setAttribute("src", target);
      }
    }
    if (lightbox && !lightbox.hidden) {
      renderLightbox();
    }
  }

  function setTheme(theme, persist = true) {
    currentTheme = theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = currentTheme;
    if (themeColorMeta) {
      themeColorMeta.content = currentTheme === "dark" ? "#111114" : "#f8f8f6";
    }
    for (const btn of themeButtons) {
      btn.setAttribute("aria-pressed", btn.dataset.themePick === currentTheme ? "true" : "false");
    }
    if (stageThemePill) {
      stageThemePill.textContent =
        currentLang === "zh"
          ? currentTheme === "dark"
            ? "切到浅色"
            : "切到深色"
          : currentTheme === "dark"
            ? "Light UI"
            : "Dark UI";
    }
    updateStageMeta(activeIndex);
    syncThemedImages(currentTheme);
    if (persist) {
      try {
        localStorage.setItem("jinn-site-theme", currentTheme);
      } catch {
        /* ignore private mode storage errors */
      }
    }
  }

  function setLanguage(lang) {
    const chosen = lang === "zh" ? "zh" : "en";
    currentLang = chosen;
    document.documentElement.lang = chosen === "zh" ? "zh-CN" : "en";
    for (const element of translations) {
      element.textContent = element.dataset[chosen];
    }
    for (const image of imageTranslations) {
      image.alt = image.dataset[chosen === "zh" ? "altZh" : "altEn"];
    }
    document.title = copy[chosen].title;
    if (description) description.content = copy[chosen].description;
    if (toggle) {
      toggle.textContent = chosen === "zh" ? "EN" : "中文";
      toggle.setAttribute("aria-label", chosen === "zh" ? "Switch to English" : "切换至中文");
      toggle.setAttribute("aria-pressed", chosen === "zh" ? "true" : "false");
    }
    updateStageMeta(activeIndex);
    setTheme(currentTheme, false);
    try {
      localStorage.setItem("jinn-site-language", chosen);
    } catch {
      /* Storage can be unavailable in private windows; the toggle still works for this page. */
    }
    const next = new URL(window.location.href);
    if (chosen === "zh") next.searchParams.set("lang", "zh");
    else next.searchParams.delete("lang");
    history.replaceState(null, "", next.pathname + next.search + next.hash);
  }

  function renderLightbox() {
    const view = VIEWS[lightboxIndex] || VIEWS[0];
    if (lightboxImg) {
      lightboxImg.src = currentTheme === "dark" ? view.dark : view.light;
      lightboxImg.alt = currentLang === "zh" ? view.altZh : view.altEn;
    }
    if (lightboxTitle) {
      lightboxTitle.textContent = currentLang === "zh" ? view.titleZh : view.titleEn;
    }
    if (lightboxCaption) {
      lightboxCaption.textContent = currentLang === "zh" ? view.captionZh : view.captionEn;
    }
  }

  function openLightbox(index) {
    lightboxIndex = Math.max(0, Math.min(VIEWS.length - 1, index));
    renderLightbox();
    if (lightbox) {
      lightbox.hidden = false;
      document.body.style.overflow = "hidden";
    }
  }

  function closeLightbox() {
    if (lightbox && !lightbox.hidden) {
      lightbox.hidden = true;
      document.body.style.overflow = "";
    }
  }

  for (const btn of themeButtons) {
    btn.addEventListener("click", () => setTheme(btn.dataset.themePick));
  }
  stageThemePill?.addEventListener("click", () => setTheme(currentTheme === "dark" ? "light" : "dark"));
  lightboxTheme?.addEventListener("click", () => setTheme(currentTheme === "dark" ? "light" : "dark"));
  stageZoomBtn?.addEventListener("click", () => openLightbox(activeIndex));

  for (const card of cards) {
    card.addEventListener("click", () => openLightbox(Number(card.dataset.card || activeIndex)));
  }

  for (const closer of document.querySelectorAll("[data-lightbox-close]")) {
    closer.addEventListener("click", closeLightbox);
  }
  lightboxPrev?.addEventListener("click", () => {
    lightboxIndex = (lightboxIndex - 1 + VIEWS.length) % VIEWS.length;
    renderLightbox();
  });
  lightboxNext?.addEventListener("click", () => {
    lightboxIndex = (lightboxIndex + 1) % VIEWS.length;
    renderLightbox();
  });
  document.addEventListener("keydown", (event) => {
    if (!lightbox || lightbox.hidden) return;
    if (event.key === "Escape") closeLightbox();
    if (event.key === "ArrowLeft") {
      lightboxIndex = (lightboxIndex - 1 + VIEWS.length) % VIEWS.length;
      renderLightbox();
    }
    if (event.key === "ArrowRight") {
      lightboxIndex = (lightboxIndex + 1) % VIEWS.length;
      renderLightbox();
    }
  });

  const reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window && !reducedMotion) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-in");
            io.unobserve(entry.target);
          }
        }
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.08 },
    );
    for (const el of reveals) io.observe(el);
  } else {
    for (const el of reveals) el.classList.add("is-in");
  }

  window.addEventListener("scroll", requestDeckRender, { passive: true });
  window.addEventListener("resize", requestDeckRender, { passive: true });

  // English is the default for every first visit. A saved choice or an explicit ?lang=zh
  // is the only thing that switches the page, so reviewers and new visitors always land
  // on the English version.
  let saved = null;
  try {
    saved = localStorage.getItem("jinn-site-language");
  } catch {
    saved = null;
  }
  const requested = new URLSearchParams(location.search).get("lang");
  const initial = requested === "zh" || requested === "en" ? requested : saved === "zh" ? "zh" : "en";
  setLanguage(initial);
  toggle?.addEventListener("click", () => setLanguage(document.documentElement.lang === "en" ? "zh" : "en"));

  renderDeck();
})();
