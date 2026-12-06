const mailbox = /^[^\s@<>,;:"\\]+@[^\s@<>,;:"\\]+\.[^\s@<>,;:"\\]+$/;
export function gmailConfigured(env) {
  return Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN && mailbox.test(env.GMAIL_SENDER || ''));
}

export function createGmailSender(env) {
  let cached;
  let pending;
  async function refresh() {
    const response = await fetch('https://oauth2.googleapis.com/token',{
      method:'POST', signal:AbortSignal.timeout(10000),
      body:new URLSearchParams({grant_type:'refresh_token',refresh_token:env.GMAIL_REFRESH_TOKEN,
        client_id:env.GMAIL_CLIENT_ID,client_secret:env.GMAIL_CLIENT_SECRET})
    });
    const data = await response.json();
    if (!response.ok || !data.access_token) {
      console.error('Gmail 발신 계정 인증 실패 (HTTP %d). 운영자 발신 승인을 다시 확인하세요.',response.status);
      throw new Error('Gmail authorization failed');
    }
    cached = {token:data.access_token,expires:Date.now()+(Number(data.expires_in)-60)*1000};
    return cached;
  }
  async function access() {
    if (cached?.expires>Date.now()) return cached;
    pending ??= refresh().finally(()=>{pending=undefined;});
    return pending;
  }
  return async function send(to,subject,text,html) {
    if (!mailbox.test(to) || !mailbox.test(env.GMAIL_SENDER)) throw new Error('Invalid mailbox');
    const part = (type, content) => [
      'Content-Type: '+type+'; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
      Buffer.from(content).toString('base64').match(/.{1,76}/g)?.join('\r\n') ?? ''
    ].join('\r\n');
    const boundary = 'gameinfo-alternative';
    const body = html ? [
      'Content-Type: multipart/alternative; boundary="'+boundary+'"', '',
      '--'+boundary, part('text/plain',text), '--'+boundary, part('text/html',html), '--'+boundary+'--'
    ].join('\r\n') : part('text/plain',text);
    const raw = Buffer.from([`From: GameInfo <${env.GMAIL_SENDER}>`,`To: ${to}`,
      `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
      'MIME-Version: 1.0',body].join('\r\n')).toString('base64url');
    for (let attempt=0;attempt<2;attempt++) {
      const credential = await access();
      const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send',{
        method:'POST',headers:{Authorization:'Bearer '+credential.token,'Content-Type':'application/json'},
        body:JSON.stringify({raw}),signal:AbortSignal.timeout(10000)
      });
      if (response.ok) return;
      if (response.status===401 && !attempt) {
        if (cached===credential) cached=undefined;
        continue;
      }
      console.error('Gmail API 발송 거절 (HTTP %d). Gmail API 사용 설정, 발송 권한 및 한도를 확인하세요.',response.status);
      throw new Error('Gmail delivery failed');
    }
  };
}
