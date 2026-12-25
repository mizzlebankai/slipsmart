document.addEventListener('DOMContentLoaded', async () => {
  await SS.init();
  let code = '';
  document.getElementById('load-code').addEventListener('click', async () => {
    const target = document.getElementById('code-result');
    try {
      code = document.getElementById('code').value.trim();
      const data = await SS.api('/api/booking-codes/' + encodeURIComponent(code));
      target.innerHTML = data.legs.map((leg) => `<div class="d-flex justify-content-between border-bottom py-2">
        <span>Match #${leg.match_id} · ${leg.selection}</span><strong>${(leg.odds / 100).toFixed(2)}</strong>
      </div>`).join('');
    } catch (err) {
      target.textContent = err.message;
    }
  });
  document.getElementById('place-code-bet').addEventListener('click', async () => {
    const message = document.getElementById('code-message');
    try {
      const result = await SS.api('/api/bets', {
        method: 'POST',
        body: { bookingCode: code, stake: Number(document.getElementById('code-stake').value) },
      });
      message.textContent = `Bet #${result.id} placed. Potential win ${result.potentialPayout}.`;
    } catch (err) {
      message.textContent = err.message;
    }
  });
});
