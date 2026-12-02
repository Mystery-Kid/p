import type { BrowserWindow } from "electron";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { captureThemeScreenshot } from "./theme-smoke";
import { musicalSnapshot } from "./workspace-smoke-data";

/** Real installed Electron geometry and interaction checks, not a web mockup. */
export async function verifyInstalledLayout(window: BrowserWindow, directory: string): Promise<void> {
  const evaluate = <T = unknown>(code: string): Promise<T> => window.webContents.executeJavaScript(`(async()=>{
    const $=id=>document.querySelector('[data-testid="'+id+'"]');
    const assert=(v,m)=>{if(!v)throw new Error('Layout: '+m)};
    const tick=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const wait=async(fn,label)=>{for(let i=0;i<120;i++){const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,50))}throw new Error('Layout timeout: '+label)};
    const click=async(id)=>{assert($(id),'Missing '+id);$(id).click();await tick()};
    const read=async()=>{const r=(await window.prism.listReleases()).find(r=>r.title==='Installed app persistence check');return window.prism.getSession(r.songIds[0])};
    const musical=(${musicalSnapshot.toString()});
    const layout=()=>JSON.parse(localStorage.getItem('prism.workspace.v1'));
    const inside=(el,label,container={left:0,top:0,right:innerWidth,bottom:innerHeight})=>{
      assert(el,label+' missing');const b=el.getBoundingClientRect();
      assert(b.width>0 && b.height>0,label+' hidden');
      assert(b.left>=container.left-1 && b.top>=container.top-1 && b.right<=container.right+1 && b.bottom<=container.bottom+1,label+' clipped or overlapping its container');
      return b;
    };
    const geometry=()=>{
      const ruler=$('timeline-ruler').getBoundingClientRect();
      for(const row of document.querySelectorAll('.timeline-track-row')){
        const header=row.querySelector('.track-controls').getBoundingClientRect();
        const lane=row.querySelector('.timeline-lane').getBoundingClientRect();
        assert(Math.abs(header.right-lane.left)<1.1,'Header/lane gap');
        assert(Math.abs(lane.left-ruler.left)<1.1,'Ruler origin mismatch');
        assert(Math.abs(header.height-lane.height)<1.1,'Independent row height mismatch');
      }
    };
    ${code}
  })()`, true);
  const original = window.getContentSize();
  const originalZoom = window.webContents.getZoomFactor();
  const metrics: unknown[] = [];
  await evaluate(`
    localStorage.setItem('prism.smoke.layout-music',musical(await read()));
    await click('menu-view');
    const reset=Array.from(document.querySelectorAll('[role="menuitem"]')).find(n=>n.textContent.includes('Restore Default Workspace'));
    assert(reset,'Default workspace command missing');reset.click();
    await wait(()=>layout().headerWidth===240 && layout().panel==='mixer' && layout().dockVisible,'baseline workspace');
  `);
  try {
    // Native-DIP sizes plus browser-zoom stress. Zoom is not a physical DPI test.
    const profiles = [
      { width: 960, height: 640, zoom: 1 },
      { width: 1280, height: 720, zoom: 1 },
      { width: 1440, height: 900, zoom: 1 },
      { width: 1920, height: 1080, zoom: 1 },
      { width: 1280, height: 800, zoom: 1.25 },
      { width: 1440, height: 960, zoom: 1.5 },
    ];
    for (const profile of profiles) {
      window.setContentSize(profile.width, profile.height);
      window.webContents.setZoomFactor(profile.zoom);
      for (const theme of ["prism", "original", "day", "starry"]) {
        const metric = await evaluate<Record<string, unknown>>(`
          document.documentElement.dataset.theme=${JSON.stringify(`theme.${theme}`)};await tick();
          const ids=['button-return-start','button-play-pause','button-stop','button-record',
            'input-tempo','select-time-signature','button-loop','button-metronome'];
          const bounds=ids.map(id=>inside($(id),id));
          for(let i=0;i<bounds.length;i++)for(let j=i+1;j<bounds.length;j++){
            const a=bounds[i],b=bounds[j];
            assert(Math.min(a.right,b.right)-Math.max(a.left,b.left)<1 ||
              Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)<1,'Essential transport controls overlap');
          }
          const arrangement=inside(document.querySelector('.arrangement'),'Arrangement');
          assert(arrangement.height>=190,'Arrangement is obscured');
          assert(arrangement.top<=190,'Repeated chrome consumes arrangement space');
          assert(document.querySelector('.track-selected .track-kind')?.textContent.includes('SELECTED'),'Track selection depends on color alone');
          inside(document.querySelector('.workstation-bottom'),'Lower dock');
          inside($('button-recording-setup'),'Recording setup access');
          inside($('dock-target-context'),'Dock target context');
          const tabs=document.querySelector('.dock-tab-scroll');
          assert(tabs,'Dedicated dock navigation missing');
          assert(tabs.scrollWidth<=tabs.clientWidth+1 || getComputedStyle(tabs).overflowX!=='hidden','Dock navigation truncates controls');
          $('tab-native').focus();await tick();
          inside($('tab-native'),'Keyboard-accessible last dock tab',tabs.getBoundingClientRect());
          $('tab-mixer').focus();await tick();
          geometry();
          return {viewport:[innerWidth,innerHeight],arrangementTop:arrangement.top,
            arrangementHeight:arrangement.height,dockHeight:document.querySelector('.workstation-bottom').getBoundingClientRect().height};
        `);
        metrics.push({ ...profile, theme, ...metric });
        await captureThemeScreenshot(window, directory,
          `layout-${profile.width}x${profile.height}-zoom${Math.round(profile.zoom * 100)}-${theme}`, 430);
      }
    }
    window.setContentSize(1440, 900);
    window.webContents.setZoomFactor(1);
    await evaluate(`
      document.documentElement.dataset.theme='theme.prism';await tick();
      const native=$('native-prepared-play');
      assert(native,'Native prepared playback was unmounted');
      window.__prismLayoutNative=native;
      const setup=$('button-recording-setup');
      setup.focus();assert(document.activeElement===setup,'Setup cannot retain keyboard focus');
    `);
    // Real keyboard activation, not a programmatic click pretending to be one.
    window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
    window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    await evaluate(`
      await tick();
      const button=$('button-recording-setup'),details=button.closest('details');
      assert(details ? details.open : button.getAttribute('aria-expanded')==='true','Keyboard cannot open recording setup');
      assert($('workflow-recording-setup').textContent.includes('Workspace audio'),'Recording target lost in setup');
      inside($('workflow-recording-setup'),'Expanded recording setup');
      assert($('native-prepared-play')===window.__prismLayoutNative,'Opening setup replaced prepared playback');
      delete window.__prismLayoutNative;
      window.__prismLayoutTransport=$('button-play-pause').getAttribute('aria-pressed');
    `);
    window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Space" });
    window.webContents.sendInputEvent({ type: "char", keyCode: " " });
    window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Space" });
    await evaluate(`
      await tick();
      const button=$('button-recording-setup'),details=button.closest('details');
      assert(details ? !details.open : button.getAttribute('aria-expanded')==='false','Space cannot close setup');
      assert($('button-play-pause').getAttribute('aria-pressed')===window.__prismLayoutTransport,'Setup Space key started global playback');
      delete window.__prismLayoutTransport;
      await click('select-mixer-master');await click('tab-effects');
      assert($('dock-target-context').textContent.includes('Master'),'FX context lost Master');
      await click('tab-piano');
      assert($('dock-target-context').textContent.includes('Workspace instrument'),'Piano shows an unrelated FX target');
    `);
    await captureThemeScreenshot(window, directory, "layout-piano-context", 430);
    await evaluate(`
      const panel=layout().panel, height=document.querySelector('.arrangement').getBoundingClientRect().height;
      await click('hide-dock');
      assert(!document.querySelector('.workstation-bottom'),'Collapsed dock still consumes space');
      assert(document.querySelector('.arrangement').getBoundingClientRect().height>height+100,'Collapsing dock did not return arrangement space');
      inside($('show-dock'),'Reopen dock');
      await click('show-dock');
      assert(layout().panel===panel && $('tab-'+panel).classList.contains('active'),'Reopening dock lost its panel');
      await click('hide-dock');
      await click('button-effects-track-smoke-instrument');
      assert(document.querySelector('.workstation-bottom') && $('tab-effects').classList.contains('active'),'Track FX did not reopen the dock');
      assert($('select-effect-track').value==='smoke-instrument','Track FX opened the wrong target');
      await click('button-global-monitor-settings-smoke-audio');
      assert($('tab-devices').classList.contains('active'),'Track global monitoring shortcut missed I/O');
      await click('tab-mixer');
      // Compact extremes must leave names, meters and all visible controls in their own row.
      const header=$('track-header-resize'),row=$('track-height-resize-smoke-instrument');
      for(let i=0;i<6;i++){header.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}));await tick()}
      for(let i=0;i<3;i++){row.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}));await tick()}
      await wait(()=>layout().headerWidth===176 && layout().trackHeights['smoke-instrument']===82,'minimum independent sizes');
      const audio=$('track-height-resize-smoke-audio');
      for(let i=0;i<3;i++){audio.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}));await tick()}
      for(const controls of document.querySelectorAll('.track-controls[data-track-id]')){
        const box=controls.getBoundingClientRect();
        for(const el of controls.querySelectorAll('button,input[type="range"],.track-kind,.track-db')){
          const b=el.getBoundingClientRect();
          if(b.width && b.height)inside(el,'Compact track '+(el.getAttribute('aria-label')||el.className),box);
        }
      }
      geometry();
      await click('tab-mixer');
      const dockGrip=$('dock-resize');
      for(let i=0;i<64 && layout().dockHeight>150;i++){dockGrip.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));await tick()}
      await wait(()=>layout().dockHeight===150,'minimum dock height persisted');
      for(const panel of ['effects','routing','sampler','drums']){
        await click('tab-'+panel);
        assert(Math.abs(document.querySelector('.workstation-bottom').getBoundingClientRect().height-150)<2,'Editor overrides saved dock height: '+panel);
      }
      $('menu-view').click();await tick();
      const reset=Array.from(document.querySelectorAll('[role="menuitem"]')).find(n=>n.textContent.includes('Restore Default Workspace'));
      assert(reset,'Restore Default Workspace missing');reset.click();
      await wait(()=>layout().headerWidth===240 && Object.keys(layout().trackHeights).length===0 && layout().panel==='mixer' && layout().dockVisible,'default layout restored');
      geometry();
      assert(musical(await read())===localStorage.getItem('prism.smoke.layout-music'),'Layout, theme, zoom, setup or panel action changed music');
    `);
    window.webContents.debugger.attach("1.3");
    try {
      await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      await evaluate(`
        assert(matchMedia('(prefers-reduced-motion: reduce)').matches,'Reduced-motion emulation failed');
        const durations=getComputedStyle($('button-play-pause')).transitionDuration.split(',');
        assert(durations.every(v=>parseFloat(v)*(v.trim().endsWith('ms')?1:1000)<20),'New transport ignores reduced motion');
      `);
    } finally {
      await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] });
      window.webContents.debugger.detach();
    }
    await writeFile(join(directory, "layout-verification.json"), JSON.stringify({
      ok: true, profiles: metrics,
      checks: ["essential transport bounds and separation", "arrangement-first chrome", "all four themes",
        "minimum header and independent row sizes", "shared ruler/lane coordinates",
        "keyboard setup disclosure", "native playback remains mounted", "panel-specific dock targets",
        "collapse/reopen keeps editor", "restore defaults", "layout-only musical-data invariant", "reduced motion"],
      limitations: ["125/150% browser zoom stress is not physical Windows DPI/hardware acceptance",
        "No physical microphone, audio device output or latency measurements"],
    }, null, 2));
  } finally {
    window.webContents.setZoomFactor(originalZoom);
    window.setContentSize(original[0], original[1]);
    await evaluate(`document.documentElement.dataset.theme='theme.prism';`);
  }
}
