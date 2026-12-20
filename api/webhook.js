export default function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).send('Method Not Allowed');
  }

  const incomingMessage = req.body?.Body || '';
  const sender = req.body?.From || '';

  console.log(`Message from ${sender}: ${incomingMessage}`);

  const replyText = incomingMessage
    ? `CURA received: "${incomingMessage}"`
    : 'CURA webhook is connected and running!';

  // Escape XML special characters so TwiML doesn't break
  const escapedReply = replyText
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Message>${escapedReply}</Message>
</Response>`;

  res.setHeader('Content-Type', 'text/xml');
  return res.status(200).send(twiml);
}
