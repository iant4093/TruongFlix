' Video queues are shared by a profile. Poll with the existing heartbeat
' so an idle TV need not resolve a large library every few seconds.
sub initVideoQueue()
    m.videoQueue = []
    m.queueVersion = ""
    m.videoRevision = ""
    m.queued = m.active.queue <> invalid
    if m.queued then m.stream.next = m.active.queue[0]
    m.videoCount = 0
    m.loadingQueue = false
    m.videoJob = invalid
end sub

sub closeQueue()
    if m.videoJob <> invalid
        m.videoJob.unobserveField("reply")
        m.videoJob.control = "STOP"
        m.videoJob = invalid
    end if
    m.loadingQueue = false
    m.videoQueue = []
end sub

sub checkQueue(first = false as boolean)
    if m.library.menus <> true or m.videoJob <> invalid or m.roomGuest or m.active.alternate <> invalid then return
    if m.active.extra = true then return
    sendVideoChange({view:"queue.observe",type:m.active.type,id:m.active.id,start:first,since:m.videoRevision,queueRevision:m.queueVersion})
end sub

sub sendVideoChange(intent as object)
    if m.videoJob <> invalid then return
    task = playbackRequest("tv",{intent:intent})
    m.videoJob = task
    task.observeField("reply","videoQueueReply")
    task.control = "RUN"
end sub

sub videoQueueReply(event as object)
    if not m.player.visible or m.videoJob = invalid then return
    if not event.getRoSGNode().isSameNode(m.videoJob) then return
    r = event.getData()
    m.videoJob = invalid
    if not r.ok
        if m.loadingQueue then roomNotice("Queue changed. Reopen it to refresh.")
        m.loadingQueue = false
        m.videoRevision = ""
        m.queueVersion = ""
        return
    end if
    data = r.data
    if data.play <> invalid
        m.chosenNext = data.play
        m.loadingQueue = false
        reportRoom({action:"title",type:data.play.type,id:data.play.id,position:data.play.resume})
        finishVideo("queued")
        return
    end if
    if data.reload = true
        checkQueue()
        return
    end if
    if data.revision <> invalid then m.videoRevision = data.revision
    if data.queueRevision <> invalid then m.queueVersion = data.queueRevision
    if data.queue <> invalid
        m.videoQueue = data.queue
        m.videoCount = data.count
        if m.queued or m.videoCount > 0
            m.queued = true
            if m.videoCount > 0
                m.stream.next = m.videoQueue[0]
                m.stream.next.queue = []
                if m.videoCount > 1 then m.stream.next.queue.push(m.videoQueue[1])
            else
                m.stream.next = invalid
            end if
        end if
    end if
    if m.loadingQueue and m.settings.visible then showVideoQueue()
    m.loadingQueue = false
end sub

sub showVideoQueue()
    m.optionsHeading.text = "Queue    ·    " + m.videoCount.toStr()
    m.menu = createObject("roSGNode","ContentNode")
    m.actions = []
    addOption("Back to playback options",{kind:"tracks"})
    for n = 0 to m.videoQueue.count()-1
        entry = m.videoQueue[n]
        addOption(entry.label,{kind:"videoChoose",index:n,track:entry,version:m.queueVersion})
    end for
    if m.videoCount > 80 then addOption("See all titles in Library options",{kind:"tracks"})
    m.options.content = m.menu
    m.options.jumpToItem = 0
    m.options.setFocus(true)
end sub

sub videoQueueOption(action as object)
    if action.kind = "videoQueue"
        m.loadingQueue = true
        checkQueue()
        if m.videoJob = invalid then showVideoQueue()
    else if action.kind = "videoChoose"
        m.videoAction = action
        subtitleMenu(action.track.label)
        addOption("Play now",{kind:"videoEdit",move:"play"})
        if action.index > 0 then addOption("Play next",{kind:"videoEdit",move:"first"})
        addOption("Remove from queue",{kind:"videoEdit",move:"remove"})
        addOption("Back to queue",{kind:"videoQueue"})
        showSubtitleChoices(1)
    else if action.kind = "videoEdit"
        if m.videoJob <> invalid then return
        chosen = m.videoAction
        m.loadingQueue = true
        sendVideoChange({view:"queue.edit",type:chosen.track.type,id:chosen.track.id,index:chosen.index,version:chosen.version,move:action.move})
    end if
end sub

sub showPlaybackInfo()
    subtitleMenu("Playback information")
    addOption(m.stream.title,{kind:"tracks"})
    if m.stream.mode = "direct" then method = "Direct play" else method = "Converted    ·    HLS"
    if m.stream.details = invalid
        addOption(method,{kind:"tracks"})
    else
        for each field in m.stream.details
            value = m.stream.details[field]
            if value <> invalid and value <> "" then addOption(field + "    ·    " + value,{kind:"tracks"})
        end for
    end if
    showSubtitleChoices()
end sub

sub styles()
    subtitleMenu("Subtitle appearance")
    style = m.stream.subStyle
    for each size in ["small","medium","large","xlarge"]
        label = ucase(left(size,1))+mid(size,2)
        if size = "xlarge" then label = "Extra large"
        addOption("Size    ·    "+label,{kind:"style",style:{size:size,background:style.background}},style.size=size)
    end for
    for each bg in ["none","shadow","translucent","solid"]
        addOption("Background    ·    "+ucase(left(bg,1))+mid(bg,2),{kind:"style",style:{size:style.size,background:bg}},style.background=bg)
    end for
    showSubtitleChoices()
end sub

sub rememberVideoChoice(value as object)
    intent = {view:"library.playback",scope:m.stream.trackScope}
    if value.quality <> invalid
        intent.quality = value.quality
    else if value.subStyle <> invalid
        intent.style = value.subStyle
    else if value.aid <> invalid
        intent.kind = "audio"
        for each track in m.stream.audioTracks
            if track.id = value.aid then intent.language = track.lang
        end for
    else if value.sid <> invalid
        intent.kind = "sub"
        if value.sid = 0 then intent.language = "off"
        for each track in m.stream.subTracks
            if track.id = value.sid then intent.language = track.lang
        end for
    else if value.language <> invalid
        intent.kind = "sub"
        intent.language = value.language
    else
        return
    end if
    if intent.kind <> invalid and m.stream.trackScope = invalid then return
    m.writer = playbackRequest("tv",{intent:intent})
    m.writer.control = "RUN"
end sub

sub keepVideo()
    if m.keepRequest <> invalid then return
    task = playbackRequest("play/keep",{})
    m.keepRequest = task
    task.observeField("reply","keptVideo")
    task.control = "RUN"
    closeOptions()
end sub

sub keptVideo()
    if m.keepRequest = invalid then return
    result = m.keepRequest.reply
    m.keepRequest = invalid
    if not m.player.visible then return
    if result.ok then roomNotice("Saved to your library") else roomNotice("Couldn’t keep this episode")
end sub
