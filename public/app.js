(function () {
  // Mobile menu toggle
  const menuToggle = document.getElementById('menu-toggle');
  const navLinks = document.getElementById('nav-links');

  if (menuToggle && navLinks) {
    menuToggle.addEventListener('click', () => {
      const isOpen = navLinks.classList.toggle('open');
      menuToggle.setAttribute('aria-expanded', String(isOpen));
    });

    navLinks.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', () => {
        navLinks.classList.remove('open');
        menuToggle.setAttribute('aria-expanded', 'false');
      });
    });
  }

  // Copy-to-clipboard buttons with playful pop
  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const text = btn.getAttribute('data-copy');
      if (!text || !navigator.clipboard) return;
      navigator.clipboard.writeText(text).then(() => {
        const original = btn.textContent;
        btn.textContent = 'Copied ✓';
        btn.classList.add('copied');
        setTimeout(() => {
          btn.textContent = original;
          btn.classList.remove('copied');
        }, 1500);
      }).catch(() => {
        // Ignore clipboard errors in restricted contexts
      });
    });
  });

  // Playful interactive walkthrough in the hero
  const wtButtons = document.querySelectorAll('.wt-step');
  const wtStage = document.getElementById('walkthrough-stage');
  const wtTitle = document.getElementById('wt-title');
  const wtDesc = document.getElementById('wt-desc');
  const wtCode = document.getElementById('wt-code');
  const wtPlayBtn = document.getElementById('walkthrough-play');

  const steps = [
    {
      title: '1. Compare two Stripe OpenAPI specs',
      desc: 'Finds renamed fields, removed parameters, type changes, and deprecated endpoints.',
      code: '$ node dist/cli/index.js report --repo ./demo-repo --from v2500 --to v2608',
    },
    {
      title: '2. Scan your non-test source files',
      desc: 'Matches Stripe SDK calls to exact endpoints, separates indirect matches, and skips secret files.',
      code: 'Found in your code: src/customers.js:12 (account_balance → balance)',
    },
    {
      title: '3. Verify in isolated Docker containers',
      desc: 'Installs from lockfile (--ignore-scripts), then runs original tests with --network=none.',
      code: 'Original tests: failed | AI-updated tests: passed (unverified-draft)',
    },
    {
      title: '4. Open a normal PR or NOT VERIFIED draft PR',
      desc: 'Normal PR if original tests pass; draft PR if only AI-updated tests pass. Never auto-merges.',
      code: 'PR opened: [NOT VERIFIED] 🔧 PatchPilot: Fix Stripe API breaking changes',
    },
  ];

  let currentStep = 0;
  let timerId = null;

  function setStep(index) {
    if (!wtStage || !wtTitle || !wtDesc || !wtCode) return;
    currentStep = index;
    wtButtons.forEach((b, i) => b.classList.toggle('active', i === index));
    wtStage.classList.add('switching');
    setTimeout(() => {
      const s = steps[index];
      wtTitle.textContent = s.title;
      wtDesc.textContent = s.desc;
      wtCode.textContent = s.code;
      wtStage.classList.remove('switching');
    }, 140);
  }

  function stopAutoPlay() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
      if (wtPlayBtn) wtPlayBtn.textContent = '▶ Play Flow';
    }
  }

  wtButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      stopAutoPlay();
      setStep(idx);
    });
  });

  if (wtPlayBtn) {
    wtPlayBtn.addEventListener('click', () => {
      if (timerId !== null) {
        stopAutoPlay();
        return;
      }
      wtPlayBtn.textContent = '⏸ Pause';
      setStep((currentStep + 1) % steps.length);
      timerId = setInterval(() => {
        setStep((currentStep + 1) % steps.length);
      }, 2400);
    });
  }

  // Smooth scroll-reveal for cards
  const cards = document.querySelectorAll('.card');
  if ('IntersectionObserver' in window && cards.length > 0) {
    cards.forEach((c) => c.classList.add('reveal-pending'));
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.remove('reveal-pending');
            entry.target.classList.add('revealed');
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.08 }
    );
    cards.forEach((c) => observer.observe(c));
  }

  // Optional live server status when served via `patchpilot serve`
  const statusPill = document.getElementById('live-status');
  const statusText = document.getElementById('live-status-text');
  if (statusPill && statusText && window.location.protocol.startsWith('http')) {
    fetch('/api/status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && data.stats) {
          statusText.textContent =
            `Server running • ${data.stats.totalRuns} run(s), ${data.stats.totalPrs} PR(s)`;
          statusPill.hidden = false;
        }
      })
      .catch(() => {
        // Static file mode; keep status pill hidden
      });
  }
})();
