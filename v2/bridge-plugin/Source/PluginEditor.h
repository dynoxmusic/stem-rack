#pragma once

#include <juce_audio_processors/juce_audio_processors.h>
#include "PluginProcessor.h"

class StemRackConnectEditor : public juce::AudioProcessorEditor,
                             private juce::Timer
{
public:
    explicit StemRackConnectEditor (StemRackConnectProcessor&);
    ~StemRackConnectEditor() override = default;

    void paint (juce::Graphics&) override;
    void resized() override;

private:
    void timerCallback() override;

    StemRackConnectProcessor& bridgeProc;
    juce::Label statusLabel;
    juce::Label bpmLabel;
    juce::Label versionLabel;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (StemRackConnectEditor)
};
