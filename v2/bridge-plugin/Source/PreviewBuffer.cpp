#include "PreviewBuffer.h"
#include "BridgeClient.h"

uint32_t hashPreviewId (const juce::String& id)
{
    uint32_t h = 2166136261u;
    for (int i = 0; i < id.length(); ++i)
    {
        h ^= (uint32_t) (uint16_t) id[i];
        h *= 16777619u;
    }
    return h;
}

void PreviewBuffer::prepare (int capacityFrames)
{
    loopCapacityFrames = juce::jmax (2, capacityFrames);
    loop.malloc ((size_t) loopCapacityFrames * kChannels);
    reset();
}

void PreviewBuffer::resetUnlocked()
{
    mode.store ((int) Mode::idle);
    syncToTransport.store (false);
    lengthFrames = 0;
    uploadFramesWritten = 0;
    startFrac = 0.0;
    loopBars = 0;
    beatsPerBar = 4;
    loopQuarters = 0.0;
    freeRunFrame = 0;
    outputFadeRemaining = 0;
    outputFadeTotal = kOutputFadeFrames;
    releaseRemaining = 0;
    transportFadeRemaining = 0;
    awaitBarGate = false;
    hostWasPlaying = false;
    lastOutL = 0.0f;
    lastOutR = 0.0f;
    if (loop != nullptr)
        juce::FloatVectorOperations::clear (loop, loopCapacityFrames * kChannels);
}

void PreviewBuffer::reset()
{
    const juce::ScopedLock sl (loopLock);
    resetUnlocked();
}

void PreviewBuffer::beginSession (uint32_t hash, int frames, double frac, bool sync, int bars, int beats,
                                  double quartersHint)
{
    const juce::ScopedLock sl (loopLock);
    resetUnlocked();
    previewHash.store (hash);
    if (frames > loopCapacityFrames)
        juce::Logger::writeToLog ("PreviewBuffer: loop truncated — requested "
                                  + juce::String (frames) + " frames, capacity "
                                  + juce::String (loopCapacityFrames));
    lengthFrames = juce::jmin (frames, loopCapacityFrames);
    startFrac = juce::jlimit (0.0, 1.0, frac);
    syncToTransport.store (sync);
    loopBars = juce::jmax (0, bars);
    beatsPerBar = juce::jmax (1, beats);
    loopQuarters = quartersHint > 0.01 ? quartersHint : 0.0;
    freeRunFrame = (int64_t) std::floor (startFrac * (double) lengthFrames);
    uploadFramesWritten = 0;
    awaitBarGate = sync;
    mode.store ((int) Mode::uploading);
}

bool PreviewBuffer::pushUploadChunk (const float* samples, int numFrames, int frameOffset)
{
    const juce::ScopedLock sl (loopLock);
    if (mode.load() != (int) Mode::uploading || samples == nullptr || numFrames <= 0)
        return false;

    if (frameOffset < 0 || frameOffset >= lengthFrames)
        return false;

    const int end = juce::jmin (frameOffset + numFrames, lengthFrames);
    const int toWrite = end - frameOffset;
    if (toWrite <= 0)
        return false;

    juce::FloatVectorOperations::copy (loop + (size_t) frameOffset * kChannels,
                                       samples,
                                       toWrite * kChannels);
    uploadFramesWritten = juce::jmax (uploadFramesWritten, end);
    return true;
}

void PreviewBuffer::finishUpload()
{
    const juce::ScopedLock sl (loopLock);
    if (mode.load() != (int) Mode::uploading)
        return;
    if (uploadFramesWritten < lengthFrames)
        lengthFrames = uploadFramesWritten;
    mode.store ((int) Mode::playing);
    outputFadeTotal = syncToTransport.load() ? kSyncFadeFrames : kOutputFadeFrames;
    outputFadeRemaining = outputFadeTotal;
}

void PreviewBuffer::requestStop()
{
    const juce::ScopedLock sl (loopLock);
    const auto m = mode.load();
    if (m == (int) Mode::idle || m == (int) Mode::stopping)
        return;
    mode.store ((int) Mode::stopping);
    releaseRemaining = kReleaseFrames;
    transportFadeRemaining = 0;
}

double PreviewBuffer::ppqAtSample (const BridgeTransportSnapshot& snap, int sampleOffset)
{
    const double sr = snap.sampleRate > 0.0 ? snap.sampleRate : 44100.0;
    const double bpm = snap.bpm > 0.0 ? snap.bpm : 120.0;
    return snap.ppq + ((double) sampleOffset / sr) * (bpm / 60.0);
}

bool PreviewBuffer::atBarLine (double ppq, int bpb)
{
    if (bpb <= 0)
        return true;
    const double bar = (double) bpb;
    double pos = std::fmod (ppq, bar);
    if (pos < 0.0)
        pos += bar;
    return pos < 0.015 || pos > bar - 0.015;
}

bool PreviewBuffer::crossedBarLine (double ppqA, double ppqB, int bpb)
{
    if (bpb <= 0)
        return false;
    const double bar = (double) bpb;
    return std::floor (ppqB / bar) > std::floor (ppqA / bar);
}

int PreviewBuffer::beatsPerBarFor (const BridgeTransportSnapshot& snap) const
{
    const int fromHost = snap.timeSigNum > 0 ? snap.timeSigNum : beatsPerBar;
    return juce::jmax (1, fromHost);
}

double PreviewBuffer::musicalLoopQuarters (const BridgeTransportSnapshot& snap) const
{
    // App uploads offline-stretched PCM — loop length is the buffer duration at host BPM,
    // not loopBars metadata (which would re-time-stretch already-rendered audio).
    if (loopQuarters > 0.01)
        return loopQuarters;

    const double sr = snap.sampleRate > 0.0 ? snap.sampleRate : 44100.0;
    const double bpm = snap.bpm > 0.0 ? snap.bpm : 120.0;
    if (lengthFrames > 0 && sr > 0.0 && bpm > 0.0)
        return (double) lengthFrames * bpm / (sr * 60.0);
    if (loopBars > 0)
        return (double) loopBars * (double) beatsPerBarFor (snap);
    return 0.0;
}

int PreviewBuffer::frameFromPpq (double ppq, const BridgeTransportSnapshot& snap) const
{
    if (lengthFrames <= 0)
        return 0;

    const double loopQuarters = musicalLoopQuarters (snap);
    if (loopQuarters < 0.01)
        return (int) std::floor (startFrac * (double) lengthFrames) % lengthFrames;

    double pos = std::fmod (ppq, loopQuarters);
    if (pos < 0.0)
        pos += loopQuarters;
    const double frac = pos / loopQuarters;
    int frame = (int) std::floor (frac * (double) lengthFrames);
    frame %= lengthFrames;
    if (frame < 0)
        frame += lengthFrames;
    return frame;
}

void PreviewBuffer::readLoopSample (int loopFrame, float& outL, float& outR) const
{
    if (lengthFrames <= 0 || loop == nullptr)
    {
        outL = outR = 0.0f;
        return;
    }

    const int wrapped = ((loopFrame % lengthFrames) + lengthFrames) % lengthFrames;
    outL = loop[(size_t) wrapped * 2] * kGain;
    outR = loop[(size_t) wrapped * 2 + 1] * kGain;

    const int x = kLoopXfadeFrames;
    if (x > 0 && lengthFrames > x * 2 && wrapped >= lengthFrames - x)
    {
        const float t = (float) (wrapped - (lengthFrames - x)) / (float) x;
        const int head = wrapped - (lengthFrames - x);
        const float hL = loop[(size_t) head * 2] * kGain;
        const float hR = loop[(size_t) head * 2 + 1] * kGain;
        const float wa = std::cos (t * juce::MathConstants<float>::halfPi);
        const float wb = std::sin (t * juce::MathConstants<float>::halfPi);
        outL = hL * wa + outL * wb;
        outR = hR * wa + outR * wb;
    }
}

float PreviewBuffer::fadeGain (int& counter, int total) const
{
    if (counter <= 0 || total <= 0)
        return 1.0f;
    const float t = 1.0f - (float) counter / (float) total;
    const float g = 1.0f - std::sin (t * juce::MathConstants<float>::halfPi);
    counter--;
    return g;
}

void PreviewBuffer::readInto (juce::AudioBuffer<float>& dest, int startSample, int numSamples,
                              const BridgeTransportSnapshot& snap)
{
    const juce::ScopedLock sl (loopLock);
    const auto m = mode.load();
    if (m == (int) Mode::idle || m == (int) Mode::uploading || numSamples <= 0 || lengthFrames <= 0)
        return;

    auto* left = dest.getWritePointer (0, startSample);
    auto* right = dest.getNumChannels() > 1 ? dest.getWritePointer (1, startSample) : nullptr;

    const bool sync = syncToTransport.load();
    const bool hostPlay = snap.playing;
    const int bpb = beatsPerBarFor (snap);

    if (sync)
    {
        if (hostPlay && ! hostWasPlaying)
        {
            awaitBarGate = true;
            transportFadeRemaining = 0;
        }
        else if (! hostPlay && hostWasPlaying)
        {
            transportFadeRemaining = kTransportFadeFrames;
        }
    }
    hostWasPlaying = hostPlay;

    double ppqPrev = ppqAtSample (snap, 0);
    bool gateOpenedThisBlock = false;

    for (int i = 0; i < numSamples; ++i)
    {
        const double ppqHere = ppqAtSample (snap, i);

        if (m == (int) Mode::stopping || releaseRemaining > 0)
        {
            float g = 1.0f;
            if (releaseRemaining > 0)
            {
                g = fadeGain (releaseRemaining, kReleaseFrames);
                if (releaseRemaining <= 0)
                {
                    for (int j = i; j < numSamples; ++j)
                    {
                        left[j] = 0.0f;
                        if (right != nullptr)
                            right[j] = 0.0f;
                    }
                    resetUnlocked();
                    return;
                }
            }
            left[i] = lastOutL * g;
            if (right != nullptr)
                right[i] = lastOutR * g;
            lastOutL *= g;
            lastOutR *= g;
            ppqPrev = ppqHere;
            continue;
        }

        if (sync && ! hostPlay)
        {
            float g = 1.0f;
            if (transportFadeRemaining > 0)
            {
                g = fadeGain (transportFadeRemaining, kTransportFadeFrames);
                int loopFrame = (int) (freeRunFrame % (int64_t) lengthFrames);
                float L, R;
                readLoopSample (loopFrame, L, R);
                L *= g;
                R *= g;
                left[i] = L;
                if (right != nullptr)
                    right[i] = R;
                lastOutL = L;
                lastOutR = R;
                freeRunFrame++;
            }
            else
            {
                left[i] = 0.0f;
                if (right != nullptr)
                    right[i] = 0.0f;
            }
            ppqPrev = ppqHere;
            continue;
        }

        if (sync && awaitBarGate)
        {
            const bool open = atBarLine (ppqHere, bpb)
                           || (i > 0 && crossedBarLine (ppqPrev, ppqHere, bpb));
            if (! open)
            {
                left[i] = 0.0f;
                if (right != nullptr)
                    right[i] = 0.0f;
                ppqPrev = ppqHere;
                continue;
            }
            awaitBarGate = false;
            gateOpenedThisBlock = true;
            // Phase-lock to DAW bar grid at the downbeat (e.g. bar 10 in FL → bar 2 of 8).
            const int phaseFrame = frameFromPpq (ppqHere, snap);
            freeRunFrame = (int64_t) phaseFrame - (int64_t) i;
            outputFadeTotal = kSyncFadeFrames;
            outputFadeRemaining = kSyncFadeFrames;
        }

        // Pre-stretched PCM from the app — play 1:1 at sample rate; sync only gates *when*
        // audibility starts (bar line). Do not map host PPQ → frame (that re-times audio).
        const int loopFrame = (int) ((freeRunFrame + i) % (int64_t) lengthFrames);

        float L, R;
        readLoopSample (loopFrame, L, R);

        float g = 1.0f;
        if (outputFadeRemaining > 0)
        {
            const float progress = 1.0f - (float) outputFadeRemaining / (float) juce::jmax (1, outputFadeTotal);
            g = std::sin (progress * juce::MathConstants<float>::halfPi);
            outputFadeRemaining--;
        }

        L *= g;
        R *= g;
        left[i] = L;
        if (right != nullptr)
            right[i] = R;
        lastOutL = L;
        lastOutR = R;
        ppqPrev = ppqHere;
    }

    if (m != (int) Mode::stopping && releaseRemaining <= 0 && (! sync || hostPlay))
    {
        // Still waiting for the bar line — do not advance the sample clock while muted.
        if (! awaitBarGate || gateOpenedThisBlock)
            freeRunFrame += numSamples;
    }
}
