#pragma once

#include <juce_audio_processors/juce_audio_processors.h>
#include <atomic>
#include "BridgeClient.h"
#include "PreviewBuffer.h"

class StemRackConnectProcessor : public juce::AudioProcessor
{
public:
    StemRackConnectProcessor();
    ~StemRackConnectProcessor() override;

    void prepareToPlay (double sampleRate, int samplesPerBlock) override;
    void releaseResources() override;
    void processBlock (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;

    juce::AudioProcessorEditor* createEditor() override;
    bool hasEditor() const override { return true; }

    const juce::String getName() const override { return JucePlugin_Name; }
    bool acceptsMidi() const override { return true; }
    bool producesMidi() const override { return false; }
    bool isMidiEffect() const override { return false; }
    double getTailLengthSeconds() const override { return 0.0; }

    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram (int) override {}
    const juce::String getProgramName (int) override { return {}; }
    void changeProgramName (int, const juce::String&) override {}

    void getStateInformation (juce::MemoryBlock&) override {}
    void setStateInformation (const void*, int) override {}

    BridgeTransportSnapshot readTransportSnapshot() const;
    bool isBridgeConnected() const { return bridgeClient.isConnected(); }

private:
    BridgeClient bridgeClient;
    PreviewBuffer previewBuffer;
    std::atomic<double> hostSampleRate { 44100.0 };

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (StemRackConnectProcessor)
};
