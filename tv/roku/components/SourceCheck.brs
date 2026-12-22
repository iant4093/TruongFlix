' The challenge belongs to the signed-in profile. Its one-time phone link
' lives in a QR code in tmp:/ and never becomes a server credential.
sub initSourceCheck()
    m.sourcePanel = m.top.findNode("sourceCheck")
    m.sourceQr = m.top.findNode("phoneCode")
    m.sourceTimer = m.top.findNode("sourceTimer")
    m.sourceTimer.observeField("fire","pollSource")
    m.sourceId = ""
    m.sourceStream = false
    m.monitor = invalid
    m.qrSlot = 0
end sub

sub monitorSource(id as string, stream as boolean)
    stopMonitor()
    m.sourceId = id
    m.sourceStream = stream
    if stream then m.status.text = "Opening stream…    ·    Back to cancel"
    m.sourceTimer.control = "start"
end sub

sub stopMonitor()
    m.sourceTimer.control = "stop"
    m.sourceId = ""
    m.sourceStream = false
    if m.monitor <> invalid
        m.monitor.unobserveField("reply")
        m.monitor.control = "STOP"
        m.monitor = invalid
    end if
    m.sourcePanel.visible = false
    m.sourceQr.uri = ""
end sub

sub cancelOpening()
    task = createObject("roSGNode","Request")
    task.host = m.host
    task.token = m.token
    task.route = "catalog/stream/cancel"
    task.body = formatJson({profile:m.profile.id,key:m.key,request:m.sourceId})
    m.sourceAbort = task
    task.control = "RUN"
    stopMonitor()
    m.task.unobserveField("reply")
    m.task.control = "STOP"
    m.task = invalid
    m.menuPending = invalid
    paintMenu()
end sub

sub pollSource()
    if m.monitor <> invalid or m.sourceId = "" then return
    task = createObject("roSGNode","Request")
    task.host = m.host
    task.token = m.token
    task.route = "tv"
    m.qrSlot = 1 - m.qrSlot
    task.previewSlot = m.qrSlot
    intent = {view:"catalog.monitor",request:m.sourceId,stream:m.sourceStream,origin:m.host}
    task.body = formatJson({profile:m.profile.id,key:m.key,intent:intent})
    task.observeField("reply","sourceReply")
    m.monitor = task
    task.control = "RUN"
end sub

sub sourceReply(event as object)
    if m.monitor = invalid or not event.getRoSGNode().isSameNode(m.monitor) then return
    m.monitor = invalid
    r = event.getData()
    if not r.ok then return
    if r.data.state = "verify"
        if r.data.uri <> invalid
            m.sourceQr.uri = r.data.uri
            m.sourcePanel.visible = true
        end if
    else
        m.sourcePanel.visible = false
        m.sourceQr.uri = ""
    end if
    if r.data.message <> invalid then m.status.text = r.data.message + "    ·    Back to return"
    if not m.sourceStream and (r.data.state = "done" or r.data.state = "confirm") and m.task = invalid
        stopMonitor()
        reloadMenu()
    end if
end sub
