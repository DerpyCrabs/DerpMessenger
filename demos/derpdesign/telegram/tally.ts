export const tallyHtml = `<button id="vote">Vote · 0</button><button id="query">Check status</button><output aria-live="polite"></output>
<script>
let votes=0;
document.querySelector('#vote').onclick=e=>{e.target.textContent='Vote · '+ ++votes};
document.querySelector('#query').onclick=async()=>{
  const output=document.querySelector('output');
  try{output.value=(await TelegramWidget.request('status')).result}catch{output.value='Status unavailable'}
};
</script>`;
