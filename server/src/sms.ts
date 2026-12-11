// SMS provider. Uses Twilio REST API when TWILIO_* env vars are set,
// otherwise logs the code to the server console (dev mode only).

const sid = process.env.TWILIO_ACCOUNT_SID;
const token = process.env.TWILIO_AUTH_TOKEN;
const from = process.env.TWILIO_FROM;

export const smsConfigured = Boolean(sid && token && from);

export async function sendSms(phone: string, text: string): Promise<void> {
  if (!smsConfigured) {
    console.log(`[sms:dev] to ${phone}: ${text}`);
    return;
  }
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${sid}:${token}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: phone, From: from!, Body: text }),
  });
  if (!res.ok) {
    throw new Error(`SMS provider error ${res.status}`);
  }
}
