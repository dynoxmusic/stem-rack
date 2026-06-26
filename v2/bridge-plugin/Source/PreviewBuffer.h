#pragma once

#include <juce_audio_basics/juce_audio_basics.h>
#include <atomic>

struct BridgeTransportSnapshot;

// Splice-style preview: app uploads one full loop; audio thread reads from host playhead (PPQ).
class PreviewBuffer
{
public:
    static constexpr int kChannels = 2;
    // 120 s @ 48 kHz — 8–16 bar loops at typical tempos must fit without truncation.
    static constexpr int kDefaultCapacityFrames = 48000 * 120;
    static constexpr int kOutputFadeFrames = 512;
    static constexpr int kSyncFadeFrames = 48;
    static constexpr int kReleaseFrames = 1536;
    static constexpr int kTransportFadeFrames = 1024;
    static constexpr int kLoopXfadeFrames = 256;
    static constexpr float kGain = 0.9f;

    void prepare (int capacityFrames = kDefaultCapacityFrames);
    void reset();

    void beginSession (uint32_t hash, int lengthFrames, double startFrac,
                       bool syncToTransport, int loopBars, int beatsPerBar,
                       double loopQuartersHint);
    bool pushUploadChunk (const float* samples, int numFrames, int frameOffset = 0);
    void finishUpload();
    void requestStop();

    void readInto (juce::AudioBuffer<float>& dest, int startSample, int numSamples,
                   const BridgeTransportSnapshot& snap);

    bool isActive() const { return mode.load() != (int) Mode::idle; }

    void setPreviewHash (uint32_t hash) { previewHash.store (hash); }
    uint32_t getPreviewHash() const { return previewHash.load(); }

private:
    enum class Mode { idle = 0, uploading, playing, stopping };

    static double ppqAtSample (const BridgeTransportSnapshot& snap, int sampleOffset);
    static bool atBarLine (double ppq, int beatsPerBar);
    static bool crossedBarLine (double ppqA, double ppqB, int beatsPerBar);
    int beatsPerBarFor (const BridgeTransportSnapshot& snap) const;
    double musicalLoopQuarters (const BridgeTransportSnapshot& snap) const;
    int frameFromPpq (double ppq, const BridgeTransportSnapshot& snap) const;
    void readLoopSample (int loopFrame, float& outL, float& outR) const;
    float fadeGain (int& counter, int total) const;
    void resetUnlocked();

    juce::HeapBlock<float> loop;
    int loopCapacityFrames = 0;
    int lengthFrames = 0;
    int uploadFramesWritten = 0;
    double startFrac = 0.0;
    int loopBars = 0;
    int beatsPerBar = 4;
    double loopQuarters = 0.0;
    std::atomic<int> mode { (int) Mode::idle };
    std::atomic<bool> syncToTransport { false };
    std::atomic<uint32_t> previewHash { 0 };
    int64_t freeRunFrame = 0;
    int outputFadeRemaining = 0;
    int outputFadeTotal = kOutputFadeFrames;
    int releaseRemaining = 0;
    int transportFadeRemaining = 0;
    bool awaitBarGate = false;
    bool hostWasPlaying = false;
    float lastOutL = 0.0f;
    float lastOutR = 0.0f;
    mutable juce::CriticalSection loopLock;
};

uint32_t hashPreviewId (const juce::String& id);
