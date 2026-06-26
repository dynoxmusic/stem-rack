#pragma once

#include <juce_core/juce_core.h>
#include "PreviewBuffer.h"

struct BridgeTransportSnapshot
{
    double bpm = 120.0;
    double ppq = 0.0;
    bool playing = false;
    bool recording = false;
    double sampleRate = 44100.0;
    int timeSigNum = 4;
    int timeSigDen = 4;
    int64_t timeInSamples = 0;
    uint64_t seq = 0;
};

// Background WebSocket client — never call from the audio thread.
class BridgeClient : private juce::Thread
{
public:
    BridgeClient();
    ~BridgeClient() override;

    void start();
    void stop();
    void setIdentity (const juce::String& daw, const juce::String& os);
    void setPreviewBuffer (PreviewBuffer* buffer) { previewBuffer = buffer; }

    void publishFromAudioThread (const BridgeTransportSnapshot& snap);
    BridgeTransportSnapshot latest() const;
    bool isConnected() const { return connected.load(); }

private:
    void run() override;
    void sendHello();
    void sendTransport (const BridgeTransportSnapshot& snap);
    void pollIncoming();
    void handleTextMessage (const juce::String& text);
    void handleBinaryMessage (const void* data, size_t size);

    std::atomic<bool> connected { false };
    std::atomic<bool> shouldRun { false };
    std::atomic<uint64_t> transportSeq { 0 };

    juce::CriticalSection snapLock;
    BridgeTransportSnapshot pendingSnap;
    BridgeTransportSnapshot latestSnap;
    juce::String dawLabel { "Unknown DAW" };
    juce::String osLabel;

    PreviewBuffer* previewBuffer = nullptr;
    juce::MemoryBlock rxBuffer;

    struct SocketImpl;
    std::unique_ptr<SocketImpl> socket;
};
