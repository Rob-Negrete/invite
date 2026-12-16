const WHATSAPP_API_VERSION = process.env.WHATSAPP_API_VERSION || 'v21.0';

function isDeployedEnvironment() {
  return ['production', 'preview'].includes(process.env.NODE_ENV) ||
    Boolean(process.env.RENDER) ||
    Boolean(process.env.GAS_RSVP_URL);
}

async function sendOtpWhatsApp(plainPhone, otp) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME || 'otp_verification';
  const templateLang = process.env.WHATSAPP_TEMPLATE_LANG || 'es_MX';

  if (!token || !phoneNumberId) {
    if (isDeployedEnvironment() && process.env.WHATSAPP_MOCK !== 'true') {
      throw new Error('WHATSAPP_TOKEN y WHATSAPP_PHONE_NUMBER_ID son obligatorios en entornos desplegados.');
    }
    const masked = `******${String(plainPhone).slice(-4)}`;
    console.log(`[WhatsApp Mock] OTP ${otp} enviado a ${masked}`);
    return {mock: true};
  }

  const to = String(plainPhone).replace(/^\+/, '');
  const response = await fetch(
    `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: templateName,
          language: {code: templateLang},
          components: [
            {
              type: 'body',
              parameters: [{type: 'text', text: otp}]
            },
            {
              type: 'button',
              sub_type: 'url',
              index: '0',
              parameters: [{type: 'text', text: otp}]
            }
          ]
        }
      })
    }
  );

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`WhatsApp Cloud API error (${response.status}): ${errorText.slice(0, 200)}`);
  }

  return response.json();
}

async function sendTextWhatsApp(toPhone, bodyText) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (!token || !phoneNumberId) {
    if (isDeployedEnvironment() && process.env.WHATSAPP_MOCK !== 'true') {
      throw new Error('WHATSAPP_ACCESS_TOKEN y WHATSAPP_PHONE_NUMBER_ID son obligatorios en entornos desplegados.');
    }
    const masked = `******${String(toPhone).slice(-4)}`;
    console.log(`[WhatsApp Mock Text] a ${masked}: ${bodyText}`);
    return {mock: true};
  }

  const to = String(toPhone).replace(/^\+/, '');
  const response = await fetch(
    `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: {body: bodyText}
      })
    }
  );

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`WhatsApp Cloud API error (${response.status}): ${errorText.slice(0, 200)}`);
  }

  return response.json();
}

module.exports = {sendOtpWhatsApp, sendTextWhatsApp};