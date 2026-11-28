import { Router } from 'express';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { sendEmail } from './email';
import { getSupportChannels } from './supportConfig';
import { authIpLimiter, emailSendLimiter } from './rateLimit';

/**
 * Public support endpoints (no login needed):
 *   GET  /support           Support page with FAQ + contact form (App Store "Support URL").
 *   GET  /support/channels  Contact details as JSON, used by the app's Help & Support screen.
 *   POST /support/contact   Contact form: forwards the message to the support inbox.
 */
const router = Router();

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

router.get('/channels', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(getSupportChannels());
});

const TOPICS = {
  account: 'Cont și autentificare',
  booking: 'Rezervări și parcare',
  payment: 'Portofel, plăți și abonamente',
  host: 'Locurile mele (gazdă)',
  safety: 'Siguranță, recenzii și sancțiuni',
  deletion: 'Ștergerea contului și a datelor',
  other: 'Altceva',
} as const;

const ContactSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(200),
  topic: z.enum(Object.keys(TOPICS) as [keyof typeof TOPICS, ...(keyof typeof TOPICS)[]]),
  message: z.string().trim().min(10).max(4000),
  // Honeypot: hidden in the page, real users leave it empty.
  website: z.string().max(0).optional().or(z.literal('')),
});

router.post(
  '/contact',
  authIpLimiter('support-contact'),
  emailSendLimiter('support-contact'),
  async (req, res): Promise<any> => {
    const parsed = ContactSchema.safeParse(req.body);
    if (!parsed.success) {
      // A filled honeypot is a bot: pretend success so it learns nothing.
      if (typeof req.body?.website === 'string' && req.body.website.length > 0) {
        return res.json({ message: 'Message sent.' });
      }
      return res.status(400).json({ error: 'Please fill in all fields correctly.', details: parsed.error.issues });
    }

    const { name, email, topic, message } = parsed.data;
    // Deliver straight to the team inbox when inbound forwarding is configured: mail from
    // our own domain to support@ is not forwarded by the inbound webhook (loop protection).
    const supportInbox = process.env.SUPPORT_FORWARD_TO?.trim() || getSupportChannels().email;
    const topicLabel = TOPICS[topic];

    try {
      await sendEmail({
        to: supportInbox,
        replyTo: email,
        subject: `[Suport] ${topicLabel} – ${name.replace(/[\r\n\t]+/g, ' ')}`.slice(0, 180),
        sender: 'Support form',
        html: `
          <p><strong>De la:</strong> ${escapeHtml(name)} &lt;${escapeHtml(email)}&gt;</p>
          <p><strong>Subiect:</strong> ${escapeHtml(topicLabel)}</p>
          <hr>
          <p style="white-space: pre-wrap;">${escapeHtml(message)}</p>
        `,
        text: `De la: ${name} <${email}>\nSubiect: ${topicLabel}\n\n${message}`,
      });
      res.json({ message: 'Message sent.' });
    } catch (error) {
      console.error('Support contact error:', error);
      res.status(502).json({ error: 'Could not send your message. Please email us directly.' });
    }
  }
);

router.get('/', (_req, res) => {
  const { email, phone, hours } = getSupportChannels();
  const nonce = randomBytes(16).toString('base64');

  const faq: { q: string; a: string }[] = [
    {
      q: 'Cum rezerv un loc de parcare?',
      a: 'Deschide aplicația, caută zona dorită pe hartă, alege un loc disponibil și apasă „Reserve space”. Selectează vehiculul, iar timpul și costul sunt afișate live până închei sesiunea.',
    },
    {
      q: 'Cum îmi listez propriul loc de parcare?',
      a: 'Deschide tab-ul „My Spots” și adaugă un loc nou cu adresa, prețul pe oră și disponibilitatea. Locurile tale rămân în același tab, unde le poți gestiona.',
    },
    {
      q: 'Cum funcționează portofelul, abonamentul Park Plus și permisele?',
      a: 'Plățile pentru parcare se fac din portofelul ParkShare. Park Plus îți oferă reduceri, iar permisele municipale pot elimina depozitul de garanție și reduc tariful orar. Le găsești în ecranul „Wallet” din cont și în tab-ul „Passes”.',
    },
    {
      q: 'De ce contul meu are un avertisment sau este suspendat?',
      a: 'Contul primește automat un avertisment sau o suspendare temporară dacă media recenziilor scade sub pragurile comunității. Detaliile și opțiunea de contestație sunt în ecranul „Trust & Safety” din contul tău. Interdicțiile permanente sunt decise doar de echipa noastră.',
    },
    {
      q: 'Am uitat parola sau nu primesc codul de verificare.',
      a: 'Folosește „Ai uitat parola?” pe ecranul de autentificare pentru a primi un cod pe email. Verifică și folderul Spam. Dacă tot nu primești codul, scrie-ne mai jos.',
    },
    {
      q: 'Cum îmi șterg contul și datele?',
      a: `Trimite-ne o cerere prin formularul de mai jos (subiect „Ștergerea contului”) sau la ${email}, de pe adresa de email a contului. Confirmăm ștergerea contului și a datelor asociate.`,
    },
  ];

  const topicOptions = Object.entries(TOPICS)
    .map(([value, label]) => `<option value="${value}">${escapeHtml(label)}</option>`)
    .join('');

  const html = `<!doctype html>
<html lang="ro">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Suport ParkShare</title>
<meta name="description" content="Ajutor și suport pentru aplicația ParkShare: întrebări frecvente și formular de contact.">
<style nonce="${nonce}">
  :root { --emerald:#009967; --deep:#006552; --ink:#101826; --slate:#62748E; --wash:#EAF9F1; --line:#E2EAE6; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color:var(--ink); background:#F9FAFB; line-height:1.6; }
  header { background:var(--deep); color:#fff; padding:40px 20px 32px; }
  .wrap { max-width:760px; margin:0 auto; }
  header h1 { margin:0 0 6px; font-size:28px; }
  header p { margin:0; opacity:.85; }
  main { padding:28px 20px 48px; }
  section { margin-bottom:36px; }
  h2 { font-size:20px; margin:0 0 14px; color:var(--deep); }
  .contacts { display:grid; gap:12px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
  .card { background:#fff; border:1px solid var(--line); border-radius:14px; padding:16px 18px; }
  .card span { display:block; font-size:13px; color:var(--slate); }
  .card a, .card strong { color:var(--ink); font-weight:600; text-decoration:none; word-break:break-word; }
  details { background:#fff; border:1px solid var(--line); border-radius:12px; padding:14px 18px; margin-bottom:10px; }
  summary { cursor:pointer; font-weight:600; }
  details p { margin:10px 0 0; color:#334155; }
  form { background:#fff; border:1px solid var(--line); border-radius:14px; padding:20px; display:grid; gap:14px; }
  label { font-size:14px; font-weight:600; display:grid; gap:6px; }
  input, select, textarea { font:inherit; padding:10px 12px; border:1px solid #CBD5D1; border-radius:10px; width:100%; }
  textarea { min-height:140px; resize:vertical; }
  .hp { position:absolute; left:-9999px; width:1px; height:1px; overflow:hidden; }
  button { font:inherit; font-weight:700; background:var(--emerald); color:#fff; border:0; border-radius:12px; padding:12px 18px; cursor:pointer; }
  button[disabled] { opacity:.6; cursor:default; }
  #status { margin:0; font-weight:600; }
  #status.ok { color:var(--deep); }
  #status.err { color:#C24141; }
  .en { font-size:14px; color:var(--slate); }
  footer { text-align:center; font-size:13px; color:var(--slate); padding:0 20px 32px; }
</style>
</head>
<body>
<header><div class="wrap">
  <h1>Suport ParkShare</h1>
  <p>Suntem aici să te ajutăm cu rezervări, plăți, contul tău și locurile pe care le închiriezi.</p>
</div></header>
<main class="wrap">
  <section>
    <h2>Contact</h2>
    <div class="contacts">
      <div class="card"><span>Email</span><a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></div>
      ${phone ? `<div class="card"><span>Telefon</span><a href="tel:${escapeHtml(phone.replace(/[^+\d]/g, ''))}">${escapeHtml(phone)}</a></div>` : ''}
      ${hours ? `<div class="card"><span>Program</span><strong>${escapeHtml(hours)}</strong></div>` : ''}
    </div>
    <p class="en">English: need help with the ParkShare app? Email <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a> or use the form below. We will get back to you by email.</p>
  </section>

  <section>
    <h2>Întrebări frecvente</h2>
    ${faq.map((item) => `<details><summary>${escapeHtml(item.q)}</summary><p>${escapeHtml(item.a)}</p></details>`).join('\n    ')}
  </section>

  <section>
    <h2>Scrie-ne</h2>
    <noscript><p>Formularul necesită JavaScript. Ne poți scrie direct la <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>.</p></noscript>
    <form id="contact" novalidate>
      <label>Nume<input name="name" required minlength="2" maxlength="100" autocomplete="name"></label>
      <label>Email<input name="email" type="email" required maxlength="200" autocomplete="email"></label>
      <label>Subiect<select name="topic" required>${topicOptions}</select></label>
      <label>Mesaj<textarea name="message" required minlength="10" maxlength="4000"></textarea></label>
      <div class="hp" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>
      <button type="submit">Trimite mesajul</button>
      <p id="status" role="status" aria-live="polite"></p>
    </form>
  </section>
</main>
<footer>© ${new Date().getFullYear()} ParkShare · park-share.ro</footer>
<script nonce="${nonce}">
  (function () {
    var form = document.getElementById('contact');
    var status = document.getElementById('status');
    var button = form.querySelector('button');
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      status.className = '';
      if (!form.checkValidity()) {
        status.className = 'err';
        status.textContent = 'Completează toate câmpurile (mesajul are minimum 10 caractere).';
        return;
      }
      var data = {};
      new FormData(form).forEach(function (value, key) { data[key] = value; });
      button.disabled = true;
      status.textContent = 'Se trimite…';
      fetch(location.pathname.replace(/\\/+$/, '') + '/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      }).then(function (res) {
        if (res.ok) {
          form.reset();
          status.className = 'ok';
          status.textContent = 'Mulțumim! Mesajul a fost trimis. Îți vom răspunde pe email.';
        } else if (res.status === 429) {
          status.className = 'err';
          status.textContent = 'Prea multe mesaje într-un timp scurt. Încearcă din nou mai târziu.';
        } else {
          status.className = 'err';
          status.textContent = 'Mesajul nu a putut fi trimis. Verifică datele sau scrie-ne pe email.';
        }
      }).catch(function () {
        status.className = 'err';
        status.textContent = 'Nu ne-am putut conecta. Verifică internetul sau scrie-ne pe email.';
      }).finally(function () {
        button.disabled = false;
      });
    });
  })();
</script>
</body>
</html>`;

  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(html);
});

export default router;
