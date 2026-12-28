' Video queues are shared by a profile. Poll with the existing heartbeat
' so an idle TV need not resolve a large library every few seconds.
function sameNext(before as dynamic, after as dynamic) as boolean
    if before = invalid or after = invalid then return false
    return before.type = after.type and before.id = after.id and before.alternate = after.alternate
end function

function queuedResume(target as object) as dynamic
    ' Let the host resolve current progress. Room members need the same
    ' explicit clock, and shuffled episodes deliberately start at zero.
    if m.room = invalid and (m.queued or target.queue <> invalid)
        if target.type = "movie" or target.resume > 0 then return invalid
    end if
    return target.resume
end function

sub initVideoQueue()
    m.videoQueue = []
    m.queueVersion = ""
    m.videoRevision = ""
    m.queued = m.active.queue <> invalid
    if m.queued
        m.stream.next = invalid
        if m.active.queue.count() > 0 then m.stream.next = m.active.queue[0]
    end if
    m.videoCount = 0
    m.loadingQueue = false
    m.pendingNext = invalid
    m.videoJob = invalid
end sub

sub closeQueue()
    if m.videoJob <> invalid
        m.videoJob.unobserveField("reply")
        m.videoJob.control = "STOP"
        m.videoJob = invalid
    end if
    m.loadingQueue = false
    m.pendingNext = invalid
    m.videoQueue = []
end sub

' The menu can outlive both the queue on the host and a poll already in
' flight. Keep the current video open until a read started on Select agrees.
sub selectNextVideo(target as object)
    if not sameNext(target, m.stream.next)
        openOptions()
        return
    end if
    if not m.queued and m.videoJob = invalid
        finishVideo("next")
        return
    end if
    m.optionParent = ""
    m.loadingQueue = false
    m.pendingNext = {target:target, waitingForPoll:m.videoJob <> invalid}
    checkQueue()
    if m.videoJob = invalid then finishVideo("next")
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
        if m.loadingQueue or m.pendingNext <> invalid then roomNotice("Queue changed. Reopen it to refresh.")
        m.loadingQueue = false
        m.pendingNext = invalid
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
            previous = m.stream.next
            if m.videoCount > 0 and m.videoQueue.count() > 0
                m.stream.next = m.videoQueue[0]
                m.stream.next.queue = []
                if m.videoQueue.count() > 1 then m.stream.next.queue.push(m.videoQueue[1])
            else
                m.stream.next = invalid
            end if
            if not sameNext(previous, m.stream.next)
                m.nextAt = invalid
                if m.promptKey = "next"
                    m.prompt.visible = false
                    m.promptKey = ""
                end if
            end if
        end if
    end if
    if m.pendingNext <> invalid
        if not m.settings.visible or m.options.itemFocused <> m.videoCursor
            m.pendingNext = invalid
        else if not sameNext(m.pendingNext.target, m.stream.next)
            openOptions()
        else if m.pendingNext.waitingForPoll
            m.pendingNext.waitingForPoll = false
            checkQueue()
        else
            finishVideo("next")
        end if
        return
    end if
    if m.loadingQueue and m.settings.visible then showVideoQueue()
    m.loadingQueue = false
end sub

sub showVideoQueue(cursor = 0 as integer)
    beginPlaybackMenu("Queue    ·    " + m.videoCount.toStr())
    for n = 0 to m.videoQueue.count()-1
        entry = m.videoQueue[n]
        addOption(entry.label,{kind:"videoChoose",index:n,track:entry,version:m.queueVersion})
    end for
    if m.videoCount > 80 then addOption("See all titles in Library options",{kind:"tracks"})
    showPlaybackMenu(cursor)
end sub

sub videoQueueOption(action as object)
    if action.kind = "videoQueue"
        m.loadingQueue = true
        checkQueue()
        if m.videoJob = invalid then showVideoQueue()
    else if action.kind = "videoChoose"
        if action.version <> m.queueVersion
            showVideoQueue()
            return
        end if
        m.videoAction = action
        beginPlaybackMenu(action.track.label, "queue")
        addOption("Play now",{kind:"videoEdit",move:"play"})
        if action.index > 0 then addOption("Play next",{kind:"videoEdit",move:"first"})
        addOption("Remove from queue",{kind:"videoEdit",move:"remove"})
        showPlaybackMenu(1)
    else if action.kind = "videoEdit"
        if m.videoJob <> invalid then return
        chosen = m.videoAction
        if chosen = invalid or chosen.version <> m.queueVersion
            showVideoQueue()
            return
        end if
        m.loadingQueue = true
        sendVideoChange({view:"queue.edit",type:chosen.track.type,id:chosen.track.id,index:chosen.index,version:chosen.version,move:action.move})
    end if
end sub

sub showPlaybackInfo()
    beginPlaybackMenu("Playback information")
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
    showPlaybackMenu()
end sub

sub styles()
    beginPlaybackMenu("Subtitle appearance")
    style = m.stream.subStyle
    for each size in ["small","medium","large","xlarge"]
        label = ucase(left(size,1))+mid(size,2)
        if size = "xlarge" then label = "Extra large"
        addOption("Size    ·    "+label,{kind:"style",style:{size:size,background:style.background}},style.size=size)
    end for
    for each bg in ["none","shadow","translucent","solid"]
        addOption("Background    ·    "+ucase(left(bg,1))+mid(bg,2),{kind:"style",style:{size:style.size,background:bg}},style.background=bg)
    end for
    showPlaybackMenu()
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
