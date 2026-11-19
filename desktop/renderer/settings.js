const $ = (id) => document.getElementById(id);

async function main() {
  const settings = await window.lens.getSettings();
  $('autostart').checked = settings.autostart === true;
  $('clickthrough').checked = settings.clickThrough === true;
  $('port').textContent = await window.lens.getPort();

  $('autostart').addEventListener('change', async (event) => {
    const applied = await window.lens.setAutostart(event.target.checked);
    $('autostart').checked = applied;
  });
  $('clickthrough').addEventListener('change', async () => {
    const applied = await window.lens.toggleClickThrough();
    $('clickthrough').checked = applied;
  });
}

main();
