#include "PluginProcessor.h"
#include "PluginEditor.h"

StemRackConnectProcessor::StemRackConnectProcessor()
    : juce::AudioProcessor (BusesProperties()
                                .withOutput ("Output", juce::AudioChannelSet::stereo(), true))
{
    previewBuffer.prepare();
    bridgeClient.setPreviewBuffer (&previewBuffer);
    const juce::PluginHostType host;
    bridgeClient.setIdentity (juce::String (host.getHostDescription()),
                              juce::SystemStats::getOperatingSystemName());
    bridgeClient.start();
}

StemRackConnectProcessor::~StemRackConnectProcessor()
{
    bridgeClient.stop();
}

void StemRackConnectProcessor::prepareToPlay (double sampleRate, int)
{
    hostSampleRate = sampleRate;
    bridgeClient.start();
}

void StemRackConnectProcessor::releaseResources()
{
    // Keep the bridge alive while the plugin is loaded — FL calls releaseResources
    // when playback stops; stopping here forced a VST reload to reconnect.
}

void StemRackConnectProcessor::processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer&)
{
    juce::ScopedNoDenormals noDenormals;
    buffer.clear();

    BridgeTransportSnapshot snap;
    snap.sampleRate = hostSampleRate.load();

    if (auto* playHead = getPlayHead())
    {
        if (auto pos = playHead->getPosition())
        {
            snap.playing = pos->getIsPlaying();
            snap.recording = pos->getIsRecording();
            snap.bpm = pos->getBpm().orFallback (snap.bpm);
            snap.ppq = pos->getPpqPosition().orFallback (snap.ppq);
            if (auto tis = pos->getTimeInSamples())
                snap.timeInSamples = *tis;
            if (auto ts = pos->getTimeSignature())
            {
                snap.timeSigNum = (int) ts->numerator;
                snap.timeSigDen = (int) ts->denominator;
            }
        }
    }

    bridgeClient.publishFromAudioThread (snap);

    previewBuffer.readInto (buffer, 0, buffer.getNumSamples(), snap);
}

juce::AudioProcessorEditor* StemRackConnectProcessor::createEditor()
{
    return new StemRackConnectEditor (*this);
}

BridgeTransportSnapshot StemRackConnectProcessor::readTransportSnapshot() const
{
    return bridgeClient.latest();
}

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new StemRackConnectProcessor();
}
