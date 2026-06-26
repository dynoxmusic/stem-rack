#include "PluginEditor.h"
#include "PluginVersion.h"

StemRackConnectEditor::StemRackConnectEditor (StemRackConnectProcessor& p)
    : juce::AudioProcessorEditor (p), bridgeProc (p)
{
    setSize (360, 184);
    statusLabel.setJustificationType (juce::Justification::centred);
    bpmLabel.setJustificationType (juce::Justification::centred);
    versionLabel.setJustificationType (juce::Justification::centred);
    versionLabel.setFont (juce::FontOptions (12.0f));
    versionLabel.setColour (juce::Label::textColourId, juce::Colours::white.withAlpha (0.45f));
    versionLabel.setText ("Connect " STEMRACK_CONNECT_VERSION_LABEL " · VST3",
                          juce::dontSendNotification);
    addAndMakeVisible (statusLabel);
    addAndMakeVisible (bpmLabel);
    addAndMakeVisible (versionLabel);
    startTimerHz (15);
}

void StemRackConnectEditor::paint (juce::Graphics& g)
{
    g.fillAll (juce::Colour (0xff12151c));
    g.setColour (juce::Colours::white.withAlpha (0.9f));
    g.setFont (juce::FontOptions (18.0f, juce::Font::bold));
    g.drawFittedText ("Stem Rack Connect", getLocalBounds().removeFromTop (42), juce::Justification::centred, 1);
}

void StemRackConnectEditor::resized()
{
    auto r = getLocalBounds().reduced (16);
    r.removeFromTop (42);
    statusLabel.setBounds (r.removeFromTop (28));
    bpmLabel.setBounds (r.removeFromTop (28));
    versionLabel.setBounds (r.removeFromTop (22));
}

void StemRackConnectEditor::timerCallback()
{
    const auto snap = bridgeProc.readTransportSnapshot();
    statusLabel.setText (bridgeProc.isBridgeConnected() ? "Connected to Stem Rack app"
                                                        : "Waiting for Stem Rack app...",
                         juce::dontSendNotification);
    bpmLabel.setText (juce::String (snap.bpm, 1) + " BPM · "
                          + (snap.playing ? "playing" : "stopped"),
                      juce::dontSendNotification);
}
