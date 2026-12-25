// Shared by the engine, live cut estimates and the response curve.
// Web Audio high-pass Q is in dB. The original 0.707 value stays exactly as shipped.
// The two Butterworth pairs together give -3 dB at cutoff and 24 dB/octave below.
const STEEP_Q = [0.541196100146197, 1.306562964876377].map(q => 20 * Math.log10(q));
function filterSettings(p, off) {
  const tight = p.bassShape === 'tight';
  const gain = off.bass ? 0 : (p.bass || 0);
  return {
    hpf: off.hpf ? 20 : (p.hpf || 30),
    steep: !off.hpf && p.hpfSlope === 24,
    shelf: tight ? 100 : p.bassShape === 'deep' ? 80 : 120,
    first: tight ? gain / 2 : gain,
    second: tight ? gain / 2 : 0
  };
}
