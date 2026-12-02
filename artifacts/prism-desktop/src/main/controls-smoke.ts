import type { BrowserWindow } from "electron";
import { captureThemeScreenshot } from "./theme-smoke";
import { musicalSnapshot } from "./workspace-smoke-data";

/** One installed-app pass over changed controls; no physical-device claims. */
export async function verifyInstalledControls(window: BrowserWindow, directory: string): Promise<void> {
  const helpers = `
    const $=id=>document.querySelector('[data-testid="'+id+'"]');
    const assert=(v,m)=>{if(!v)throw new Error(m)};
    const wait=async(fn,label)=>{for(let i=0;i<120;i++){const r=await fn();if(r)return r;await new Promise(r=>setTimeout(r,50))}throw new Error('Controls timeout: '+label)};
    const click=async(id)=>{const node=await wait(() => $(id),id);node.click();await new Promise(r=>setTimeout(r,0));};
    const read=async()=>{const r=(await window.prism.listReleases()).find(r=>r.title==='Installed app persistence check');return window.prism.getSession(r.songIds[0])};
    const musical=(${musicalSnapshot.toString()});
    const value=(element,next)=>{Object.getOwnPropertyDescriptor(element.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value').set.call(element,next);element.dispatchEvent(new Event(element.tagName==='SELECT'?'change':'input',{bubbles:true}));};
  `;
  const evaluate = <T = unknown>(code: string): Promise<T> =>
    window.webContents.executeJavaScript(`(async()=>{${helpers}\n${code}})()`, true);
  await evaluate(`
    await wait(async()=>(await read()).tracks.find(t=>t.id==='smoke-audio').clips[0]?.waveform.length,'waveform hydration');
    assert($('workflow-recording-setup').textContent.includes('Workspace audio'),'Take target not visible');
    localStorage.setItem('prism.smoke.controls-baseline',musical(await read()));
  `);
  const pointer = async (id: string, dx: number, cancel = false) => {
    const point = await evaluate<{ x: number; y: number }>(`
      const element=$(${JSON.stringify(id)}); element.scrollIntoView({block:'nearest',inline:'nearest'});
      const b=element.getBoundingClientRect();return {x:Math.round(b.left+b.width/2),y:Math.round(b.top+b.height/2)};
    `);
    window.webContents.sendInputEvent({ type: "mouseMove", ...point });
    window.webContents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
    window.webContents.sendInputEvent({ type: "mouseMove", x: point.x + dx, y: point.y, button: "left" });
    await new Promise(resolve => setTimeout(resolve, 80));
    if (cancel) await evaluate(`
      const captured=Array.from(document.querySelectorAll('*')).find(n=>n.hasPointerCapture?.(1));
      (captured || $(${JSON.stringify(id)})).dispatchEvent(new PointerEvent('pointercancel',{pointerId:1,bubbles:true}));
    `);
    window.webContents.sendInputEvent({ type: "mouseUp", x: point.x + dx, y: point.y, button: "left", clickCount: 1 });
    await new Promise(resolve => setTimeout(resolve, 100));
  };
  await pointer("midi-clip-workspace-midi", 2);
  await evaluate(`
    $('midi-clip-workspace-midi').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
    await wait(()=>$('piano-note-workspace-note'),'piano note');
  `);
  await pointer("piano-note-workspace-note", 2);
  await pointer("piano-note-workspace-note", 15, true);
  await evaluate(`
    await new Promise(r=>setTimeout(r,500));
    assert(musical(await read())===localStorage.getItem('prism.smoke.controls-baseline'),'Selection jitter or cancelled note drag changed music');
    await click('tab-mixer');await click('select-mixer-master');await click('tab-effects');
    assert($('select-effect-chain-target').value==='master','Mixer Master did not reach FX');
    await click('tab-routing');await click('tab-effects');
    assert($('select-effect-chain-target').value==='master','Master target reset on panel switch');
    await click('tab-mixer');await click('select-mixer-smoke-instrument');await click('tab-effects');
    assert($('select-effect-chain-target').value==='track' && $('select-effect-track').value==='smoke-instrument','Track target not synchronized');
    const input=$('input-effects-search');input.focus();value(input,'chorus');
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true}));
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'r',bubbles:true}));
    input.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true}));
    assert(!$('button-record').getAttribute('aria-pressed') || $('button-record').getAttribute('aria-pressed')==='false','Text entry fired Record');
    await new Promise(r=>setTimeout(r,400));
    assert(musical(await read())===localStorage.getItem('prism.smoke.controls-baseline'),'Target changes or text entry changed music');
    value(input,'');input.blur();
  `);
  // Existing edit commands and history must behave identically from tool clicks.
  await evaluate(`
    const ruler=$('timeline-ruler'), bounds=ruler.getBoundingClientRect();
    ruler.dispatchEvent(new MouseEvent('click',{clientX:bounds.left+54,clientY:bounds.top+10,bubbles:true}));
    await click('button-tool-split');
  `);
  await evaluate(`
    await click('midi-clip-workspace-midi');
    await wait(async()=>(await read()).tracks.find(t=>t.id==='smoke-instrument').midiClips.length===2,'MIDI split tool persisted');
    await click('button-undo');
    await wait(async()=>musical(await read())===localStorage.getItem('prism.smoke.controls-baseline'),'split undo restored exact notes');
    await click('button-tool-select');
    await click('tab-routing');document.querySelector('.rp-add-bus').click();
  `);
  await evaluate(`
    const name=document.querySelector('#rp-new-bus-name');value(name,'Workflow test bus');name.form.requestSubmit();
    const bus=await wait(async()=>(await read()).buses.find(b=>b.name==='Workflow test bus'),'created bus');
    localStorage.setItem('prism.smoke.controls-bus',bus.id);
    document.querySelector('[data-testid="routing-bus-'+bus.id+'"] .rp-bus-select').click();
    await wait(()=>document.querySelector('[data-testid="routing-bus-'+bus.id+'"] .rp-bus-select').getAttribute('aria-pressed')==='true','selected bus feedback');
    assert(!document.querySelector('.rp-track.selected'),'Routing selected both a bus and a track');
    await click('tab-effects');
    assert($('select-effect-chain-target').value==='bus' && $('select-effect-bus').value===bus.id,'Routing bus did not reach FX');
    await click('button-browse-add-equalizer');
    await wait(async()=>(await read()).buses.find(b=>b.id===bus.id).effects.length===1,'bus effect persisted');
    await click('button-browse-add-reverb');
    await wait(async()=>(await read()).buses.find(b=>b.id===bus.id).effects.length===2,'second bus effect persisted');
  `);
  await evaluate(`
    const busId=localStorage.getItem('prism.smoke.controls-bus');
    const first=document.querySelector('.effect-unit');
    first.querySelector('input[type=checkbox]').click();
    await wait(async()=>(await read()).buses.find(b=>b.id===busId).effects[0].enabled===false,'bus bypass persisted');
    first.focus();first.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
    await wait(async()=>(await read()).buses.find(b=>b.id===busId).effects[0].type==='reverb','keyboard chain reorder persisted');
    await click('tab-mixer');
    assert($('select-mixer-bus-'+busId).getAttribute('aria-pressed')==='true','Bus target lost when returning to mixer');
    await click('tab-effects');
    assert($('select-effect-bus').value===busId,'Bus target reset when returning to FX');
    for(let i=0;i<5;i++){
      const before=musical(await read());await click('button-undo');
      await wait(async()=>musical(await read())!==before,'undo bus or effect edit');
    }
    assert(musical(await read())===localStorage.getItem('prism.smoke.controls-baseline'),'Undo did not restore routing and effects exactly');
  `);
  // Readability and keyboard controls at the actual minimum desktop content size.
  const original = window.getContentSize();
  window.setContentSize(960, 640);
  try {
    for (const theme of ["theme.prism", "theme.original", "theme.day", "theme.starry"]) {
      await evaluate(`
        document.documentElement.dataset.theme=${JSON.stringify(theme)};
        await click('tab-mixer');
        const play=$('button-play-pause').getBoundingClientRect();
        assert(play.left>=0 && play.right<=innerWidth,'Transport clipped at minimum window size');
        const setup=$('workflow-recording-setup').getBoundingClientRect();
        assert(setup.right<=innerWidth,'Recording setup overflows');
        const dock=document.querySelector('.workstation-bottom').getBoundingClientRect();
        assert(dock.bottom<=innerHeight+1,'Dock falls below the minimum-size desktop window');
        $('select-mixer-master').focus();
        assert(document.activeElement===$('select-mixer-master'),'Mixer target cannot retain keyboard focus');
      `);
      await captureThemeScreenshot(window, directory, `controls-${theme.slice(6)}.png`);
    }
  } finally {
    window.setContentSize(original[0], original[1]);
    await evaluate(`document.documentElement.dataset.theme='theme.prism';await click('tab-mixer');`);
  }
}
