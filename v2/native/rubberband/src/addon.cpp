// N-API binding around Rubber Band Library, driven in OFFLINE mode at the highest
// quality (R3 "finer" engine). Offline is exactly what this app wants: a sound is
// rendered once into a buffer, then looped in real time, so we trade a little render
// latency for maximum stretch/pitch quality.
//
// Exposed JS API:
//   stretch(channels, sampleRate, timeRatio, pitchScale, formant) -> [Float32Array, ...]
//     channels    : Array<Float32Array>  (one entry per audio channel, all same length)
//     sampleRate  : number (Hz)
//     timeRatio   : number  output_duration / input_duration  (e.g. soundBPM/projectBPM)
//     pitchScale  : number  frequency multiplier  (e.g. 2^(semitones/12))
//     formant     : boolean preserve formants (good for solo vocals; off for full loops)
//
// Build: see ../../../binding.gyp. Source vendored by scripts/fetch-rubberband.sh.

#include <napi.h>
#include <rubberband/RubberBandStretcher.h>

#include <vector>
#include <algorithm>
#include <cstring>

using RubberBand::RubberBandStretcher;

Napi::Value Stretch(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 4 || !info[0].IsArray()) {
    Napi::TypeError::New(env, "stretch(channels[], sampleRate, timeRatio, pitchScale, formant?)")
        .ThrowAsJavaScriptException();
    return env.Null();
  }

  Napi::Array inChannels = info[0].As<Napi::Array>();
  const size_t channels = inChannels.Length();
  const double sampleRate = info[1].As<Napi::Number>().DoubleValue();
  const double timeRatio = info[2].As<Napi::Number>().DoubleValue();
  const double pitchScale = info[3].As<Napi::Number>().DoubleValue();
  const bool formant = info.Length() > 4 && info[4].ToBoolean().Value();

  if (channels == 0) {
    Napi::TypeError::New(env, "at least one channel required").ThrowAsJavaScriptException();
    return env.Null();
  }

  // Copy the input out of the JS heap so it stays valid for the whole render.
  std::vector<std::vector<float>> input(channels);
  size_t nframes = 0;
  for (size_t c = 0; c < channels; c++) {
    Napi::Float32Array arr = inChannels.Get(c).As<Napi::Float32Array>();
    const size_t len = arr.ElementLength();
    if (c == 0) nframes = len;
    input[c].assign(arr.Data(), arr.Data() + len);
  }
  if (nframes == 0) {
    Napi::TypeError::New(env, "empty input").ThrowAsJavaScriptException();
    return env.Null();
  }

  int options =
      RubberBandStretcher::OptionProcessOffline |   // two-pass offline (study then process)
      RubberBandStretcher::OptionEngineFiner |      // R3 — the high-quality engine
      RubberBandStretcher::OptionPitchHighQuality |
      RubberBandStretcher::OptionChannelsTogether;  // preserve stereo image across a loop
  if (formant) options |= RubberBandStretcher::OptionFormantPreserved;

  RubberBandStretcher ts(static_cast<size_t>(sampleRate), channels, options,
                         timeRatio, pitchScale);
  ts.setExpectedInputDuration(nframes);

  const size_t BLOCK = 1024;
  std::vector<const float *> inPtrs(channels);

  // Pass 1: study the whole input (offline mode requires this for best results).
  for (size_t pos = 0; pos < nframes; pos += BLOCK) {
    const size_t n = std::min(BLOCK, nframes - pos);
    const bool last = (pos + n >= nframes);
    for (size_t c = 0; c < channels; c++) inPtrs[c] = input[c].data() + pos;
    ts.study(inPtrs.data(), n, last);
  }

  // Pass 2: process the whole input, draining output as it becomes available.
  std::vector<std::vector<float>> output(channels);
  std::vector<std::vector<float>> ret(channels);
  std::vector<float *> outPtrs(channels);

  auto drain = [&]() {
    int avail;
    while ((avail = ts.available()) > 0) {
      for (size_t c = 0; c < channels; c++) {
        ret[c].resize(static_cast<size_t>(avail));
        outPtrs[c] = ret[c].data();
      }
      const size_t got = ts.retrieve(outPtrs.data(), static_cast<size_t>(avail));
      for (size_t c = 0; c < channels; c++) {
        output[c].insert(output[c].end(), ret[c].begin(), ret[c].begin() + got);
      }
    }
  };

  for (size_t pos = 0; pos < nframes; pos += BLOCK) {
    const size_t n = std::min(BLOCK, nframes - pos);
    const bool last = (pos + n >= nframes);
    for (size_t c = 0; c < channels; c++) inPtrs[c] = input[c].data() + pos;
    ts.process(inPtrs.data(), n, last);
    drain();
  }
  drain();  // flush any tail after the final block

  Napi::Array result = Napi::Array::New(env, channels);
  for (size_t c = 0; c < channels; c++) {
    Napi::Float32Array out = Napi::Float32Array::New(env, output[c].size());
    if (!output[c].empty()) {
      std::memcpy(out.Data(), output[c].data(), output[c].size() * sizeof(float));
    }
    result.Set(static_cast<uint32_t>(c), out);
  }
  return result;
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("stretch", Napi::Function::New(env, Stretch));
  exports.Set("engine", Napi::String::New(env, "rubberband-r3-offline"));
  return exports;
}

NODE_API_MODULE(rubberband, Init)
