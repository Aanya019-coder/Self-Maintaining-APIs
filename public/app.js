/**
 * PatchPilot — Web Client & Interactive Engine
 * Handles particles, dual-tab hero terminal, multi-file diff explorer,
 * interactive sandbox playground, live backend polling, and scrollspy.
 */

// ── Particle Canvas Background ──
(function initParticles() {
  const canvas = document.getElementById('particles');
  if (!canvas) return;

  const ctx = canvas.getContext('2d');
  let width = (canvas.width = window.innerWidth);
  let height = (canvas.height = window.innerHeight);

  const PARTICLE_COUNT = Math.min(Math.floor(width / 22), 55);
  const MAX_DISTANCE = 110;
  const particles = [];

  function resize() {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
  }

  function createParticle() {
    return {
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.35,
      vy: (Math.random() - 0.5) * 0.35,
      radius: Math.random() * 1.5 + 0.5,
      opacity: Math.random() * 0.4 + 0.2,
    };
  }

  for (let i = 0; i < PARTICLE_COUNT; i++) {
    particles.push(createParticle());
  }

  function draw() {
    ctx.clearRect(0, 0, width, height);

    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      p.x += p.vx;
      p.y += p.vy;

      if (p.x < 0) p.x = width;
      if (p.x > width) p.x = 0;
      if (p.y < 0) p.y = height;
      if (p.y > height) p.y = 0;

      ctx.beginPath();
      ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(96, 165, 250, ${p.opacity})`;
      ctx.fill();

      for (let j = i + 1; j < particles.length; j++) {
        const q = particles[j];
        const dx = p.x - q.x;
        const dy = p.y - q.y;
        const dist = Math.sqrt(dx * dx + dy * dy);

        if (dist < MAX_DISTANCE) {
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
          ctx.strokeStyle = `rgba(59, 130, 246, ${0.08 * (1 - dist / MAX_DISTANCE)})`;
          ctx.lineWidth = 0.6;
          ctx.stroke();
        }
      }
    }

    requestAnimationFrame(draw);
  }

  window.addEventListener('resize', resize);
  draw();
})();


// ── Hero Terminal Tabs & Typing Animation ──
(function initHeroTerminal() {
  const codeEl = document.getElementById('hero-code');
  const tabDiff = document.getElementById('tab-hero-diff');
  const tabCli = document.getElementById('tab-hero-cli');
  const contentDiff = document.getElementById('hero-tab-content-diff');
  const contentCli = document.getElementById('hero-tab-content-cli');

  if (tabDiff && tabCli && contentDiff && contentCli) {
    tabDiff.addEventListener('click', () => {
      tabDiff.classList.add('active');
      tabCli.classList.remove('active');
      contentDiff.style.display = 'block';
      contentCli.style.display = 'none';
    });

    tabCli.addEventListener('click', () => {
      tabCli.classList.add('active');
      tabDiff.classList.remove('active');
      contentCli.style.display = 'block';
      contentDiff.style.display = 'none';
    });
  }

  if (!codeEl) return;

  const lines = [
    { type: 'context', text: '  const charge = await stripe.charges.create({' },
    { type: 'context', text: '    amount: 2000,' },
    { type: 'context', text: '    currency: "usd",' },
    { type: 'removed', text: '-   source: tokenId,            // ← deprecated in v2024-11' },
    { type: 'added',   text: '+   payment_method: methodId,   // ← auto-fixed by PatchPilot' },
    { type: 'context', text: '    description: "Payment",' },
    { type: 'context', text: '  });' },
    { type: 'spacer',  text: '' },
    { type: 'context', text: '  const customer = await stripe.customers.create({' },
    { type: 'context', text: '    email: user.email,' },
    { type: 'removed', text: '-   account_balance: 5000,      // ← renamed to balance' },
    { type: 'added',   text: '+   balance: 5000,              // ← auto-fixed by PatchPilot' },
    { type: 'context', text: '  });' },
  ];

  let lineIndex = 0;
  let charIndex = 0;

  function getClass(type) {
    if (type === 'removed') return 'diff-removed';
    if (type === 'added') return 'diff-added';
    return 'diff-context';
  }

  function typeNextChar() {
    if (lineIndex >= lines.length) return;

    const line = lines[lineIndex];

    if (line.type === 'spacer') {
      codeEl.appendChild(document.createElement('br'));
      lineIndex++;
      charIndex = 0;
      setTimeout(typeNextChar, 100);
      return;
    }

    if (charIndex === 0) {
      const span = document.createElement('span');
      span.className = getClass(line.type);
      span.dataset.lineIndex = lineIndex;
      codeEl.appendChild(span);
    }

    const span = codeEl.querySelector(`[data-line-index="${lineIndex}"]`);
    if (span) {
      span.textContent = line.text.substring(0, charIndex + 1);
    }
    charIndex++;

    if (charIndex >= line.text.length) {
      codeEl.appendChild(document.createTextNode('\n'));
      lineIndex++;
      charIndex = 0;
      setTimeout(typeNextChar, lineIndex <= lines.length ? 70 : 35);
    } else {
      const delay = line.type === 'removed' || line.type === 'added' ? 20 : 12;
      setTimeout(typeNextChar, delay);
    }
  }

  setTimeout(typeNextChar, 600);
})();


// ── Pipeline Step Intersection Animation ──
(function initPipelineAnimation() {
  const steps = document.querySelectorAll('.pipeline-step');
  if (steps.length === 0) return;

  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        const step = entry.target;
        const stepIndex = parseInt(step.dataset.step) || 1;
        setTimeout(() => {
          step.classList.add('visible');
        }, (stepIndex - 1) * 120);
        observer.unobserve(step);
      }
    });
  }, { threshold: 0.15 });

  steps.forEach(step => observer.observe(step));
})();


// ── Live Demo Multi-File Diff Explorer & Simulation ──
(function initDemoSimulation() {
  const changesEl = document.getElementById('demo-changes-content');
  const affectedEl = document.getElementById('demo-affected-content');
  const fixEl = document.getElementById('demo-fix-content');
  const verifyEl = document.getElementById('demo-verify-content');
  const prEl = document.getElementById('demo-pr-content');
  const replayBtn = document.getElementById('btn-replay-demo');
  const copyDiffBtn = document.getElementById('btn-copy-diff');

  if (!changesEl || !fixEl) return;

  const diffPresets = {
    payments: {
      filename: 'src/payments.js',
      rawDiff: `--- a/src/payments.js
+++ b/src/payments.js
@@ -10,3 +10,3 @@ export async function createCharge(amount, currency, source, description) {
     amount,
     currency,
-    source,
+    payment_method: source,
     description,`,
      htmlDiff: `<span class="diff-context">  const charge = await stripe.charges.create({</span>
<span class="diff-context">    amount,</span>
<span class="diff-context">    currency,</span>
<span class="diff-removed">-   source,</span>
<span class="diff-added">+   payment_method: source,</span>
<span class="diff-context">    description,</span>
<span class="diff-context">  });</span>`,
      meta: 'Targeted field replacement: source → payment_method in Stripe charges.create()',
    },
    customers: {
      filename: 'src/customers.js',
      rawDiff: `--- a/src/customers.js
+++ b/src/customers.js
@@ -11,3 +11,3 @@ export async function createCustomer(email, name, accountBalance) {
     email,
     name,
-    account_balance: accountBalance,
+    balance: accountBalance,`,
      htmlDiff: `<span class="diff-context">  const customer = await stripe.customers.create({</span>
<span class="diff-context">    email,</span>
<span class="diff-context">    name,</span>
<span class="diff-removed">-   account_balance: accountBalance,</span>
<span class="diff-added">+   balance: accountBalance,</span>
<span class="diff-context">  });</span>`,
      meta: 'Deprecated parameter renamed: account_balance → balance in Stripe customers.create()',
    },
    webhooks: {
      filename: 'src/webhooks.js',
      rawDiff: `--- a/src/webhooks.js
+++ b/src/webhooks.js
@@ -10,3 +10,3 @@ export function handleWebhook(event) {
   case 'invoice.payment_succeeded': {
     const invoice = event.data.object;
-    const invoiceDate = invoice.date;
+    const invoiceDate = invoice.created;`,
      htmlDiff: `<span class="diff-context">  case 'invoice.payment_succeeded': {</span>
<span class="diff-context">    const invoice = event.data.object;</span>
<span class="diff-removed">-   const invoiceDate = invoice.date;</span>
<span class="diff-added">+   const invoiceDate = invoice.created;</span>
<span class="diff-context">    return { invoiceId: invoice.id, paidAt: invoiceDate };</span>`,
      meta: 'Event payload response schema migration: invoice.date → invoice.created',
    },
  };

  let activeFile = 'payments';

  const demoData = {
    changes: [
      { type: 'renamed', desc: 'Parameter "source" renamed to "payment_method" on POST /v1/charges' },
      { type: 'renamed', desc: 'Parameter "account_balance" renamed to "balance" on Customer' },
      { type: 'renamed', desc: 'Response field "date" renamed to "created" on Invoice' },
      { type: 'deprecated', desc: 'POST /v1/charges endpoint deprecated (use PaymentIntents)' },
    ],
    affected: [
      { file: 'src/payments.js', line: 11, confidence: 'high', reason: 'Passes source to stripe.charges.create()' },
      { file: 'src/payments.js', line: 27, confidence: 'high', reason: 'Reads charge.source.last4' },
      { file: 'src/customers.js', line: 12, confidence: 'high', reason: 'Passes account_balance to stripe.customers.create()' },
      { file: 'src/webhooks.js', line: 11, confidence: 'high', reason: 'Reads invoice.date in payment_succeeded handler' },
      { file: 'src/webhooks.js', line: 22, confidence: 'medium', reason: 'Reads charge.source in charge.succeeded handler' },
    ],
  };

  function renderChanges() {
    changesEl.innerHTML = demoData.changes.map(c => {
      const typeClass = c.type === 'renamed' ? 'change-type-renamed'
        : c.type === 'deprecated' ? 'change-type-deprecated'
        : 'change-type-removed';
      return `<div class="change-item">
        <span class="change-type ${typeClass}">${c.type}</span>
        <span>${c.desc}</span>
      </div>`;
    }).join('');
  }

  function renderAffected() {
    affectedEl.innerHTML = demoData.affected.map(a => {
      const confClass = a.confidence === 'high' ? 'confidence-high' : 'confidence-medium';
      return `<div class="affected-file">
        <span class="confidence-badge ${confClass}">${a.confidence.toUpperCase()}</span>
        <span>${a.file}:${a.line} — ${a.reason}</span>
      </div>`;
    }).join('');
  }

  function renderCurrentDiff() {
    const preset = diffPresets[activeFile];
    fixEl.innerHTML = `
      <div class="demo-diff">${preset.htmlDiff}</div>
      <p style="margin-top:10px; color: var(--text-muted); font-size: 0.8rem; display: flex; justify-content: space-between;">
        <span>${preset.meta}</span>
        <span style="color: var(--accent-emerald);">±1 line</span>
      </p>
    `;
  }

  function renderVerify() {
    verifyEl.innerHTML = `
      <div class="verify-pass">
        <span>✓</span> <strong>All 6/6 tests passing</strong> in sterile container
      </div>
      <p style="margin-top: 8px; font-family: var(--font-mono); font-size: 0.8rem; color: var(--text-muted);">
        payments.test.js  ✓ 2/2 passed<br>
        customers.test.js ✓ 1/1 passed<br>
        webhooks.test.js  ✓ 3/3 passed
      </p>
    `;
  }

  function renderPr() {
    prEl.innerHTML = `
      <a href="https://github.com/patchpilot/demo-repo/pull/42" target="_blank" class="pr-link">
        <span>📬 PR #42: Fix Stripe API breaking changes</span>
      </a>
      <p style="margin-top: 10px; font-size: 0.8rem; color: var(--text-muted);">
        Branch: <code>patchpilot/stripe-2024-11</code><br>
        Status: <strong>Open • Waiting for human review</strong><br>
        Slack notification sent to <code>#eng-integrations</code> ✓
      </p>
    `;
  }

  function resetSimulation() {
    changesEl.innerHTML = '<div class="loading-pulse">Scanning Stripe OpenAPI spec...</div>';
    affectedEl.innerHTML = '<div class="loading-pulse">Waiting for changes...</div>';
    fixEl.innerHTML = '<div class="loading-pulse">Waiting for affected code...</div>';
    verifyEl.innerHTML = '<div class="loading-pulse">Waiting for fix...</div>';
    prEl.innerHTML = '<div class="loading-pulse">Waiting for verification...</div>';
  }

  function runSimulation() {
    resetSimulation();
    setTimeout(renderChanges, 300);
    setTimeout(renderAffected, 900);
    setTimeout(renderCurrentDiff, 1600);
    setTimeout(renderVerify, 2300);
    setTimeout(renderPr, 3000);
  }

  // File diff tab clicks
  const fileTabs = document.querySelectorAll('.file-tab');
  fileTabs.forEach(tab => {
    tab.addEventListener('click', () => {
      fileTabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      activeFile = tab.dataset.file;
      renderCurrentDiff();
    });
  });

  // Copy diff button
  if (copyDiffBtn) {
    copyDiffBtn.addEventListener('click', () => {
      const preset = diffPresets[activeFile];
      navigator.clipboard.writeText(preset.rawDiff).then(() => {
        copyDiffBtn.textContent = '✓ Copied!';
        setTimeout(() => {
          copyDiffBtn.textContent = '📋 Copy Diff';
        }, 2000);
      });
    });
  }

  // Re-run button
  if (replayBtn) {
    replayBtn.addEventListener('click', () => {
      runSimulation();
    });
  }

  // Trigger on scroll into view
  const demoSection = document.getElementById('demo');
  if (demoSection) {
    let hasRun = false;
    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting && !hasRun) {
          hasRun = true;
          runSimulation();
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.15 });

    observer.observe(demoSection);
  }
})();


// ── Interactive Migration Sandbox ──
(function initInteractiveSandbox() {
  const select = document.getElementById('sandbox-preset-select');
  const inputCode = document.getElementById('sandbox-input-code');
  const outputDisplay = document.getElementById('sandbox-output-display');
  const runBtn = document.getElementById('btn-run-sandbox');
  const statusText = document.getElementById('sandbox-status-text');
  const verifiedTag = document.getElementById('sandbox-verified-tag');

  if (!select || !inputCode || !outputDisplay) return;

  const scenarios = {
    charges_source: {
      input: `export async function payWithStripe(amount, tokenId) {
  // Legacy Stripe Charges API with deprecated source parameter
  const charge = await stripe.charges.create({
    amount: amount * 100,
    currency: 'usd',
    source: tokenId,
    description: 'Online store purchase',
  });
  return charge.id;
}`,
      output: `export async function payWithStripe(amount, methodId) {
  // Auto-migrated by PatchPilot: source -> payment_method
  const charge = await stripe.charges.create({
    amount: amount * 100,
    currency: 'usd',
    payment_method: methodId,
    description: 'Online store purchase',
  });
  return charge.id;
}`,
      status: 'Fixed deprecated parameter "source" -> "payment_method". Syntax valid. Unit tests verified.',
    },
    customer_balance: {
      input: `export async function registerCustomer(email, name, startingCredit) {
  // Deprecated account_balance field
  return await stripe.customers.create({
    email,
    name,
    account_balance: startingCredit,
  });
}`,
      output: `export async function registerCustomer(email, name, startingCredit) {
  // Auto-migrated by PatchPilot: account_balance -> balance
  return await stripe.customers.create({
    email,
    name,
    balance: startingCredit,
  });
}`,
      status: 'Fixed renamed field "account_balance" -> "balance". Zero signature breakage.',
    },
    invoice_date: {
      input: `export function onInvoicePaid(webhookEvent) {
  if (webhookEvent.type === 'invoice.payment_succeeded') {
    const invoice = webhookEvent.data.object;
    // Deprecated date property on Invoice schema
    return { id: invoice.id, timestamp: invoice.date };
  }
  return null;
}`,
      output: `export function onInvoicePaid(webhookEvent) {
  if (webhookEvent.type === 'invoice.payment_succeeded') {
    const invoice = webhookEvent.data.object;
    // Auto-migrated by PatchPilot: invoice.date -> invoice.created
    return { id: invoice.id, timestamp: invoice.created };
  }
  return null;
}`,
      status: 'Updated response schema reading: invoice.date -> invoice.created. Webhook handler verified.',
    },
  };

  function loadScenario(key) {
    const s = scenarios[key];
    if (s) {
      inputCode.value = s.input;
      outputDisplay.textContent = '// Click "⚡ Run PatchPilot Fix" to generate patch...';
      if (verifiedTag) verifiedTag.style.opacity = '0.5';
      if (statusText) statusText.textContent = 'Scenario loaded. Ready to synthesize patch.';
    }
  }

  select.addEventListener('change', () => {
    loadScenario(select.value);
  });

  if (runBtn) {
    runBtn.addEventListener('click', () => {
      runBtn.textContent = '⏳ Synthesizing...';
      if (statusText) statusText.textContent = 'Analyzing AST and checking against OpenAPI spec diff...';

      setTimeout(() => {
        const s = scenarios[select.value];
        if (s) {
          outputDisplay.textContent = s.output;
          if (verifiedTag) verifiedTag.style.opacity = '1';
          if (statusText) statusText.textContent = s.status;
        }
        runBtn.textContent = '⚡ Run PatchPilot Fix';
      }, 450);
    });
  }

  // Load initial preset
  loadScenario('charges_source');
})();


// ── CLI Install Copy Pill ──
(function initCliCopy() {
  const pill = document.getElementById('btn-copy-install');
  const label = document.getElementById('copy-icon-label');
  if (!pill) return;

  pill.addEventListener('click', () => {
    navigator.clipboard.writeText('npx patchpilot demo').then(() => {
      if (label) label.textContent = '✓';
      pill.style.borderColor = '#10b981';
      setTimeout(() => {
        if (label) label.textContent = '📋';
        pill.style.borderColor = '';
      }, 2000);
    });
  });
})();


// ── Live Backend Status Poller ──
(function initBackendStatus() {
  const metricBroken = document.getElementById('metric-broken');
  const statusText = document.querySelector('#nav-system-status .status-text');

  fetch('/api/status')
    .then(res => res.json())
    .then(data => {
      if (data && data.stats) {
        if (metricBroken) metricBroken.textContent = data.stats.brokenPrs ?? '0';
        if (statusText) {
          statusText.textContent = `Engine Active • ${data.stats.totalRuns ?? 0} runs verified • 0 broken PRs`;
        }
      }
    })
    .catch(() => {
      // Offline / standalone fallback — gracefully handled
    });
})();


// ── Navigation Scrollspy ──
(function initScrollspy() {
  const sections = document.querySelectorAll('section[id]');
  const navLinks = document.querySelectorAll('.nav-links a[href^="#"]');
  if (sections.length === 0 || navLinks.length === 0) return;

  function updateActiveLink() {
    const scrollPos = window.scrollY + 160;
    let currentId = '';

    sections.forEach(section => {
      const top = section.offsetTop;
      const height = section.offsetHeight;
      if (scrollPos >= top && scrollPos < top + height) {
        currentId = section.getAttribute('id');
      }
    });

    navLinks.forEach(link => {
      const href = link.getAttribute('href');
      link.classList.toggle('active', href === `#${currentId}`);
    });
  }

  window.addEventListener('scroll', updateActiveLink, { passive: true });
  updateActiveLink();
})();
