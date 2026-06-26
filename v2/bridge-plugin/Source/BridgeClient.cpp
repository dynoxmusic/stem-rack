#include "BridgeClient.h"

namespace
{
constexpr int kBridgePort = 45892;

juce::String makeWebSocketKey()
{
    uint8_t bytes[16];
    for (int i = 0; i < 16; ++i)
        bytes[i] = (uint8_t) juce::Random().nextInt (256);
    return juce::Base64::toBase64 (bytes, 16);
}

bool performWebSocketHandshake (juce::StreamingSocket& socket)
{
    const auto key = makeWebSocketKey();
    juce::String req;
    req << "GET / HTTP/1.1\r\n"
        << "Host: 127.0.0.1:" << kBridgePort << "\r\n"
        << "Upgrade: websocket\r\n"
        << "Connection: Upgrade\r\n"
        << "Sec-WebSocket-Key: " << key << "\r\n"
        << "Sec-WebSocket-Version: 13\r\n"
        << "\r\n";

    if (socket.write (req.toRawUTF8(), (int) req.getNumBytesAsUTF8()) <= 0)
        return false;

    juce::MemoryOutputStream resp;
    char chunk[512];
    const int deadline = juce::Time::getMillisecondCounter() + 3000;

    while (juce::Time::getMillisecondCounter() < deadline)
    {
        const int n = socket.read (chunk, (int) sizeof (chunk), false);
        if (n > 0)
        {
            resp.write (chunk, (size_t) n);
            const auto text = resp.toString();
            if (text.contains ("\r\n\r\n"))
                return text.contains ("101");
        }
        else
        {
            juce::Thread::sleep (5);
        }
    }

    return false;
}

void sendWsText (juce::StreamingSocket& socket, const juce::String& text)
{
    const auto utf8 = text.toUTF8();
    const size_t len = strlen (utf8.getAddress());
    juce::MemoryOutputStream frame;
    frame.writeByte ((char) 0x81);
    if (len < 126)
    {
        frame.writeByte ((char) (0x80 | (char) len));
    }
    else if (len < 65536)
    {
        frame.writeByte ((char) (0x80 | 126));
        frame.writeByte ((char) ((len >> 8) & 0xff));
        frame.writeByte ((char) (len & 0xff));
    }
    else
    {
        return;
    }
    juce::Random mask;
    char masking[4];
    for (int i = 0; i < 4; ++i)
        masking[i] = (char) mask.nextInt (256);
    frame.write (masking, 4);
    for (size_t i = 0; i < len; ++i)
        frame.writeByte ((char) (utf8.getAddress()[i] ^ masking[i % 4]));
    socket.write (frame.getData(), (int) frame.getDataSize());
}

constexpr uint32_t kPreviewMagic = 0x534B4352u; // 'SRCK'

bool tryParseServerWsFrame (juce::MemoryBlock& rx, bool& isBinary, juce::MemoryBlock& payload)
{
    auto* data = static_cast<const uint8_t*> (rx.getData());
    const size_t size = rx.getSize();
    if (size < 2)
        return false;

    const uint8_t opcode = data[0] & 0x0f;
    const bool masked = (data[1] & 0x80) != 0;
    uint64_t payloadLen = data[1] & 0x7f;
    size_t header = 2;

    if (payloadLen == 126)
    {
        if (size < 4)
            return false;
        payloadLen = ((uint64_t) data[2] << 8) | (uint64_t) data[3];
        header = 4;
    }
    else if (payloadLen == 127)
    {
        if (size < 10)
            return false;
        payloadLen = 0;
        for (int i = 0; i < 8; ++i)
            payloadLen = (payloadLen << 8) | data[2 + i];
        header = 10;
    }

    if (masked)
        header += 4;

    if (size < header + payloadLen)
        return false;

    const uint8_t* src = data + header;
    if (masked)
    {
        const uint8_t* mask = data + header - 4;
        payload.setSize (payloadLen, true);
        auto* dst = static_cast<uint8_t*> (payload.getData());
        for (size_t i = 0; i < payloadLen; ++i)
            dst[i] = src[i] ^ mask[i % 4];
    }
    else
    {
        payload.setSize (payloadLen, true);
        memcpy (payload.getData(), src, payloadLen);
    }

    rx.removeSection (0, header + (size_t) payloadLen);
    isBinary = opcode == 0x02;
    return opcode == 0x01 || opcode == 0x02;
}
} // namespace

struct BridgeClient::SocketImpl
{
    std::unique_ptr<juce::StreamingSocket> socket;
};

BridgeClient::BridgeClient() : juce::Thread ("StemRackConnectClient")
{
    socket = std::make_unique<SocketImpl>();
}

BridgeClient::~BridgeClient()
{
    stop();
}

void BridgeClient::start()
{
    shouldRun = true;
    if (! isThreadRunning())
        startThread();
}

void BridgeClient::setIdentity (const juce::String& daw, const juce::String& os)
{
    dawLabel = daw.isNotEmpty() ? daw : "Unknown DAW";
    osLabel = os;
}

void BridgeClient::stop()
{
    shouldRun = false;
    signalThreadShouldExit();
    if (socket && socket->socket)
        socket->socket->close();
    waitForThreadToExit (2000);
    connected = false;
}

void BridgeClient::publishFromAudioThread (const BridgeTransportSnapshot& snap)
{
    const juce::ScopedLock sl (snapLock);
    pendingSnap = snap;
}

BridgeTransportSnapshot BridgeClient::latest() const
{
    const juce::ScopedLock sl (snapLock);
    return latestSnap;
}

void BridgeClient::run()
{
    while (! threadShouldExit() && shouldRun.load())
    {
        socket->socket = std::make_unique<juce::StreamingSocket>();
        if (! socket->socket->connect ("127.0.0.1", kBridgePort, 2000))
        {
            connected = false;
            wait (250);
            continue;
        }

        if (! performWebSocketHandshake (*socket->socket))
        {
            connected = false;
            socket->socket->close();
            wait (250);
            continue;
        }

        rxBuffer.reset();
        pollIncoming();
        connected = true;
        sendHello();
        pollIncoming();

        int lastTransportMs = (int) juce::Time::getMillisecondCounter();

        while (! threadShouldExit() && shouldRun.load())
        {
            pollIncoming();

            const int now = (int) juce::Time::getMillisecondCounter();
            if (now - lastTransportMs >= 33)
            {
                BridgeTransportSnapshot snap;
                {
                    const juce::ScopedLock sl (snapLock);
                    snap = pendingSnap;
                    latestSnap = snap;
                }
                sendTransport (snap);
                lastTransportMs = now;
            }

            wait (1);
        }

        connected = false;
        socket->socket->close();
    }
}

void BridgeClient::sendHello()
{
    if (! socket || ! socket->socket)
        return;

    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    o->setProperty ("type", "hello");
    o->setProperty ("v", 1);
    o->setProperty ("plugin", "StemRackConnect");
    o->setProperty ("pluginVersion", "0.2.5");
    o->setProperty ("daw", dawLabel);
    o->setProperty ("host", osLabel);
    sendWsText (*socket->socket, juce::JSON::toString (juce::var (o.get())));
}

void BridgeClient::sendTransport (const BridgeTransportSnapshot& snap)
{
    if (! socket || ! socket->socket)
        return;

    const auto seq = ++transportSeq;
    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    o->setProperty ("type", "transport");
    o->setProperty ("seq", (juce::int64) seq);
    o->setProperty ("bpm", snap.bpm);
    o->setProperty ("ppq", snap.ppq);
    o->setProperty ("playing", snap.playing);
    o->setProperty ("recording", snap.recording);
    o->setProperty ("sampleRate", snap.sampleRate);
    o->setProperty ("timeInSamples", juce::String (snap.timeInSamples));

    juce::Array<juce::var> ts;
    ts.add (snap.timeSigNum);
    ts.add (snap.timeSigDen);
    o->setProperty ("timeSig", ts);

    sendWsText (*socket->socket, juce::JSON::toString (juce::var (o.get())));
}

void BridgeClient::pollIncoming()
{
    if (! socket || ! socket->socket)
        return;

    char chunk[4096];
    for (;;)
    {
        const int n = socket->socket->read (chunk, (int) sizeof (chunk), false);
        if (n <= 0)
            break;
        rxBuffer.append (chunk, (size_t) n);
    }

    for (;;)
    {
        bool isBinary = false;
        juce::MemoryBlock payload;
        if (! tryParseServerWsFrame (rxBuffer, isBinary, payload))
            break;

        if (isBinary)
            handleBinaryMessage (payload.getData(), payload.getSize());
        else
            handleTextMessage (payload.toString());
    }
}

void BridgeClient::handleTextMessage (const juce::String& text)
{
    if (! previewBuffer)
        return;

    const auto parsed = juce::JSON::parse (text);
    if (! parsed.isObject())
        return;

    const auto type = parsed.getProperty ("type", {}).toString();
    if (type == "preview_start")
    {
        const auto id = parsed.getProperty ("id", {}).toString();
        const int lengthFrames = (int) parsed.getProperty ("lengthFrames", 0);
        const double startFrac = (double) parsed.getProperty ("startFrac", 0.0);
        const bool syncToTransport = (bool) parsed.getProperty ("syncToTransport", false);
        const int loopBars = (int) parsed.getProperty ("loopBars", 0);
        const int beatsPerBar = (int) parsed.getProperty ("beatsPerBar", 4);
        const double loopQuarters = (double) parsed.getProperty ("loopQuarters", 0.0);
        previewBuffer->beginSession (hashPreviewId (id), lengthFrames, startFrac,
                                     syncToTransport, loopBars, beatsPerBar, loopQuarters);
    }
    else if (type == "preview_ready")
    {
        previewBuffer->finishUpload();
    }
    else if (type == "preview_stop")
    {
        previewBuffer->requestStop();
    }
}

void BridgeClient::handleBinaryMessage (const void* data, size_t size)
{
    if (! previewBuffer || ! previewBuffer->isActive() || data == nullptr || size < 16)
        return;

    const auto* bytes = static_cast<const uint8_t*> (data);
    const uint32_t magic = (uint32_t) bytes[0]
                         | ((uint32_t) bytes[1] << 8)
                         | ((uint32_t) bytes[2] << 16)
                         | ((uint32_t) bytes[3] << 24);
    if (magic != kPreviewMagic)
        return;

    const uint32_t idHash = (uint32_t) bytes[4]
                          | ((uint32_t) bytes[5] << 8)
                          | ((uint32_t) bytes[6] << 16)
                          | ((uint32_t) bytes[7] << 24);
    if (idHash != previewBuffer->getPreviewHash())
        return;

    const uint32_t frameOffset = (uint32_t) bytes[8]
                               | ((uint32_t) bytes[9] << 8)
                               | ((uint32_t) bytes[10] << 16)
                               | ((uint32_t) bytes[11] << 24);
    const uint32_t frameCount = (uint32_t) bytes[12]
                              | ((uint32_t) bytes[13] << 8)
                              | ((uint32_t) bytes[14] << 16)
                              | ((uint32_t) bytes[15] << 24);
    const size_t pcmBytes = (size_t) frameCount * PreviewBuffer::kChannels * sizeof (float);
    if (size < 16 + pcmBytes || frameCount == 0)
        return;

    previewBuffer->pushUploadChunk (reinterpret_cast<const float*> (bytes + 16),
                                    (int) frameCount,
                                    (int) frameOffset);
}
