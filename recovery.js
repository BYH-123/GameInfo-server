import { gmailConfigured, createGmailSender } from './gmail-recovery.js';
import express from 'express';

function escapeHtml(value) {
  return value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

function recoveryCard(link,title,body,button,fallback) {
  const href = escapeHtml(link.href);
  return `<div lang="ko" style="background:#090f1e;padding:24px 12px;font-family:Arial,sans-serif">
          <div style="max-width:460px;margin:auto;padding:28px;background:#172237;border:1px solid #34465d;border-radius:12px;color:#eef5ff">
            <strong style="font-size:24px;color:#ffffff">Game<span style="color:#22e1ef">Info</span></strong>
            <h1 style="font-size:22px;margin:24px 0 12px">${title}</h1>
            <p style="line-height:1.6">${body}</p>
            <a href="${href}" style="display:inline-block;background:#22e1ef;color:#091321;padding:14px 24px;border-radius:6px;text-decoration:none;font-weight:bold">${button}</a>
            <p style="margin-top:24px;font-size:13px;color:#c1ccda">버튼이 보이지 않으면 <a style="color:#22e1ef" href="${href}">${fallback}</a>를 눌러 주세요.</p>
            <p style="font-size:13px;color:#c1ccda">직접 요청하지 않았다면 이 메일을 무시해 주세요.</p>
          </div></div>`;
}

export function configureRecovery(app, pool, env, baseURL) {
  const provider = env.RECOVERY_MAIL_PROVIDER || 'resend';
  const enabled = provider === 'gmail' ? gmailConfigured(env) : provider === 'resend' && Boolean(env.RESEND_API_KEY && env.RECOVERY_EMAIL_FROM);
  const send = provider === 'gmail' ? createGmailSender(env) : sendResend;
  async function sendResend(to, subject, text, html) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from:env.RECOVERY_EMAIL_FROM, to:[to], subject, text, html }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      const body = await response.json().catch(()=>null);
      const message = typeof body?.message === 'string' ? body.message : '';
      const code = /^[a-z_]{1,64}$/.test(body?.name) ? body.name : 'unknown';
      const hint = /only send testing emails/i.test(message) ? '테스트 수신 주소가 Resend 계정 이메일과 다릅니다.'
        : /domain.*not verified/i.test(message) ? '발신 도메인 인증을 확인하세요.'
        : 'Resend Logs에서 같은 시각의 요청을 확인하세요.';
      console.error(`계정 복구 메일 발송 거절 (Resend HTTP ${response.status}, ${code}): ${hint}`);
    }
  }
  const until = new Map();
  const windowMs = 15 * 60 * 1000;
  function limited(key, limit) {
    const now = Date.now();
    const entry = until.get(key);
    if (entry?.end > now) return ++entry.count > limit;
    for (const [k,v] of until) if (v.end <= now) until.delete(k);
    if (until.size >= 10000) return true;
    until.set(key,{count:1,end:now+windowMs});
    return false;
  }
  const paths = ['/api/auth/find-id','/api/auth/request-password-reset'];
  app.post(paths, (req,res,next)=>{
    if (!enabled) return res.sendStatus(503);
    if (limited('ip:'+req.ip,10)) return res.sendStatus(429);
    next();
  });
  app.post(paths[0], express.json({limit:'4kb'}), async (req,res)=>{
    const name = req.body?.name;
    const domain = req.body?.domain;
    if (typeof name !== 'string' || !name.trim() || name.length>60 || typeof domain !== 'string' ||
        domain.length>253 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(domain)) return res.sendStatus(400);
    if (!limited('nickname:'+JSON.stringify([name.trim(),domain.toLowerCase()]),2)) {
      const {rows} = await pool.query(`select u.email, array(select a."providerId" from game_auth.account a where a."userId"=u.id) as providers
        from game_auth."user" u where u.name=$1 and lower(split_part(u.email,'@',2))=$2 limit 2`,[name.trim(),domain.toLowerCase()]);
      if (rows.length===1) {
        const {email,providers} = rows[0];
        const labels = {credential:'이메일',google:'구글',naver:'네이버'};
        const methods = providers.map(p=>labels[p]).filter(Boolean).join(', ');
        const link = new URL('/#login',baseURL);
        const body = `가입 이메일 · <strong>${escapeHtml(email)}</strong><br>로그인 방식 · ${escapeHtml(methods)}`;
        const html = recoveryCard(link,'아이디 찾기 안내',body,'GameInfo 로그인하기','로그인 화면 열기');
        void send(email,'[GameInfo] 아이디 찾기 안내',`가입 이메일: ${email}\n로그인 방식: ${methods}\n로그인: ${link.href}\n본인이 요청하지 않았다면 이 메일을 무시해 주세요.`,html).catch(logFailure);
      }
    }
    res.json({status:true});
  });
  function logFailure() { console.error('계정 복구 메일 전송 실패: DB 연결, 메일 서비스 연결 또는 시간 초과를 확인하세요.'); }
  return {
    resetPasswordTokenExpiresIn: 15*60, revokeSessionsOnPasswordReset:true,
    ...(enabled && {sendResetPassword: ({user,token})=>{
      // Send tokens only to existing password accounts. Social-only accounts recover at their provider.
      if (limited('password:'+user.id,3)) return;
      void pool.query('select 1 from game_auth.account where "userId"=$1 and "providerId"=$2',[user.id,'credential']).then(({rowCount})=>{
        if (!rowCount) return;
        const link = new URL('/',baseURL);
        link.hash = new URLSearchParams({resetPassword:token}).toString();
        const html = recoveryCard(link,'비밀번호 재설정','아래 버튼을 눌러 GameInfo에서 새 비밀번호를 설정해 주세요. 링크는 15분 동안 유효해요.','새 비밀번호 설정하기','재설정 페이지 열기');
        return send(user.email,'[GameInfo] 비밀번호 재설정',`15분 안에 아래 링크를 열어 새 비밀번호를 설정해 주세요.\n${link.href}\n본인이 요청하지 않았다면 이 메일을 무시해 주세요.`,html);
      }).catch(logFailure);
    }}),
  };
}
