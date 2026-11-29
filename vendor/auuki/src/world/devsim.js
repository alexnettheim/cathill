// Development only (Ride page URL with ?world-sim): pretend to be a trainer.
// It feeds power, cadence and heart rate into Auuki as window events, which is the same path the
// Bluetooth layer uses after parsing FTMS data (reactive-connectable.js: xf.dispatch('power', …)).
// Everything downstream (Auuki's speed model, distance, recording, the world) runs for real.

const send = (type, data) => window.dispatchEvent(new CustomEvent(type, { detail: { data } }));

export function startDevSim({ hz = 4, offset = 0 } = {}) {
    let db = null, t = 0, hr = 95, noise = 0;
    for (const e of ['db:powerTarget', 'db:watchStatus', 'db:elapsed']) addEventListener(e, ev => { db = ev.detail.data; });
    const timer = setInterval(() => {
        t += 1 / hz;
        noise += (-noise * 0.3 + (Math.random() - 0.5) * 14) / hz;
        const target = db?.powerTarget || 200;
        const running = db?.watchStatus === 'started';
        const power = running ? Math.max(0, Math.round(target + offset + noise)) : 0;
        hr += ((running ? 70 + power * 0.38 : 80) - hr) / (25 * hz);
        send('power', power);
        send('cadence', running ? Math.round(88 + Math.sin(t / 9) * 3) : 0);
        send('heartRate', Math.round(hr));
    }, 1000 / hz);
    console.log('CATHILL World: dev trainer simulator running');
    return { stop: () => clearInterval(timer), setOffset: v => { offset = v; } };
}
